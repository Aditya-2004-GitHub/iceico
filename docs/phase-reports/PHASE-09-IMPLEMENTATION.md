# Phase 9 Implementation Report: Shared Inbox and Realtime

**Updated:** 2026-12-03

## 1. Architecture Summary

Phase 9 builds a tenant-isolated WhatsApp Shared Inbox with realtime Socket.IO updates on top of the existing Phase 1–8 architecture:

- Reuses `Conversation`, `Message`, `MessageEvent`, `OutboxEvent`, `Contact`, `TenantMembership`, and `AuditLog` in `prisma/schema.prisma`.
- Uses `withTenantContext` and `withTenantAndUserContext` (`app_user`, PostgreSQL RLS) across all REST and Socket.IO data paths.
- Uses transactional `OutboxEvent` persistence with post-commit realtime delivery (direct emit from API, Redis Pub/Sub relay from BullMQ Worker to API, and `@socket.io/redis-adapter` for multi-instance fan-out when `REDIS_URL` is set).
- Preserves PostgreSQL + REST APIs as the authoritative source of truth; the Angular UI deduplicates realtime messages by ID and resynchronizes via REST on Socket.IO reconnect.

## 2. Database Migration

Migration `20261203160000_phase9_shared_inbox_realtime`:

- Extends `conversations` with:
  - `unread_count` (`INTEGER NOT NULL DEFAULT 0`)
  - `last_message_preview` (`VARCHAR(240)`)
  - `closed_at` (`TIMESTAMPTZ(6)`)
- Adds composite indexes `(tenant_id, assigned_user_id, status, last_message_at DESC)` and `(tenant_id, unread_count)`.
- Reuses existing RLS-protected `outbox_events` for transactional event storage.

## 3. Shared Inbox APIs

- `GET /api/v1/conversations` (`contacts:read`) — Cursor-paginated conversation list with search (contact name/phone), status (`ALL`, `OPEN`, `PENDING`, `RESOLVED`, `CLOSED`), assignment (`all`, `mine`, `unassigned`, `assigned`), `unreadOnly`, and `unreadConversations` count.
- `GET /api/v1/conversations/members` (`contacts:read`) — Active workspace members eligible for assignment.
- `GET /api/v1/conversations/:conversationId` (`contacts:read`) — Conversation summary with contact and assignee details.
- `GET /api/v1/conversations/:conversationId/messages` (`contacts:read`) — Chronological cursor-paginated message history.
- `PATCH /api/v1/conversations/:conversationId/assignment` (`messages:send`, CSRF) — Assign/reassign/unassign to an active member of the same tenant (records `AuditLog` + `OutboxEvent`).
- `PATCH /api/v1/conversations/:conversationId/status` (`messages:send`, CSRF) — Open, close, resolve, or mark pending (records `AuditLog` + `OutboxEvent`).
- `POST /api/v1/conversations/:conversationId/read` (`contacts:read`, CSRF) — Resets `unread_count` to `0` and emits `conversation.unread.updated`.

## 4. Socket.IO Realtime & Outbox Architecture

- **Handshake Authentication (`apps/api/src/realtime/socket.server.ts`)**: Authenticates via the `wa_access` `HttpOnly` cookie, verifies JWT signature, validates `Session` (`revokedAt IS NULL`, `expiresAt > now()`, `tid === activeTenantId`), verifies active `TenantMembership` + `contacts:read` inside `withTenantAndUserContext`, and joins only the server-derived `tenant:{tenantId}` room.
- **Conversation Room Subscriptions**: `conversation:subscribe` verifies the `conversationId` UUID exists in `socket.data.tenantId` under RLS before joining `tenant:{tenantId}:conversation:{conversationId}`.
- **Events**: `conversation.created`, `conversation.updated`, `conversation.assigned`, `conversation.closed`, `conversation.reopened`, `conversation.unread.updated`, `message.created`, and `message.status.updated`.
- **Worker Relay (`apps/worker/src/realtime/outbox-publisher.ts`)**: Inbound webhooks and outbound worker status updates write `OutboxEvent` inside the DB transaction and publish `RealtimeEventEnvelope` to Redis Pub/Sub (`REALTIME_PUBSUB_CHANNEL`) after commit.

## 5. Angular Shared Inbox UI

- **Route & Navigation**: `/inbox` (protected by `authGuard`) and **Shared Inbox** link in `SidebarComponent`.
- **Three-Column Layout (`apps/web/src/app/features/inbox/inbox.component.ts`, `.css`)**:
  - **Left**: Search, `All` / `Unread` / `Open` / `Closed` filters, assignment filter, unread badges, preview, timestamp, assignee.
  - **Center**: Chronological message bubbles, delivery/read status, **Text** & **Template** composer, consent warning, connection status pill (`Live` / `Reconnecting...`), and reconnect REST resync.
  - **Right**: Contact profile/consent, status selector, and team member assignment controls.

## 6. Independent Security Review

- **Cookie-only Socket Auth & Session Revocation**: Unauthenticated and revoked/expired sessions are rejected in `io.use(...)`; verified in `phase9.integration.test.ts`.
- **Cross-Tenant Room Isolation**: Clients cannot supply `tenantId` or raw room names; `conversation:subscribe` rejects cross-tenant `conversationId`s and Tenant B receives zero Tenant A events.
- **Assignment Authorization & Audit Integrity**: Target `assignedUserId` is validated against `ACTIVE` `TenantMembership` in the same tenant; assignment and status mutations run inside `withTenantAndUserContext` and write `AuditLog` + `OutboxEvent` atomically.
- **Redis Adapter Deployment**: Redis Pub/Sub and `@socket.io/redis-adapter` run strictly server-to-server over private `REDIS_URL`; Redis is never exposed to browsers.

## 7. Test & Quality Check Results

| Check                  | Result   | Details                                                                           |
| :--------------------- | :------- | :-------------------------------------------------------------------------------- |
| `npm run test:db`      | **PASS** | 2/2 files, 14/14 tests passed                                                     |
| `npm run test:api`     | **PASS** | 9/10 files passed, 1 skipped (`meta.live.test.ts`); 35/36 tests passed, 1 skipped |
| `npm run test:worker`  | **PASS** | 3/3 files, 7/7 tests passed                                                       |
| `npm run test:web`     | **PASS** | 8/8 files, 33/33 tests passed                                                     |
| `npm run format:check` | **PASS** | All matched files formatted                                                       |
| `npm run lint`         | **PASS** | Exited 0                                                                          |
| `npm run typecheck`    | **PASS** | Exited 0                                                                          |
| `npm run build`        | **PASS** | Exited 0                                                                          |
| `git diff --check`     | **PASS** | Exited 0                                                                          |

## 8. Remaining Limitations

- Socket.IO Redis adapter and worker-to-API Redis Pub/Sub require `REDIS_URL` on a private backend network; if Redis is temporarily unavailable, Socket.IO falls back to in-memory single-instance delivery while `OutboxEvent` rows remain persisted in PostgreSQL and REST resync restores state on reconnect.
- Meta Embedded Signup callback/config issue remains deferred and unmodified.
- Pre-Phase 9 authentication/proxy changes in the working tree remain separate and uncommitted.

## 9. Phase Status

- **Implementation & Verification**: Complete
- **Independent Security & Reliability Audit**: Passed (see Section 10)
- **Commit and Push**: Not authorized (awaiting user review)
- **Phase 10**: Not started

## 10. Independent Security, Reliability and Regression Audit

### Audit Findings & Fixes

| Severity   | Area                | Finding                                                                                                                                                                                                                                               | Fix Applied                                                                                                                                           | Regression Test                                                              | Status    |
| :--------- | :------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------- | :-------- |
| **High**   | Socket.IO Lifecycle | Handshake validated session & membership, but open sockets were not disconnected if the session was revoked/expired or membership was suspended later.                                                                                                | Added `isSocketStillAuthorized`, per-subscribe revalidation, and `revalidateActiveSockets()` (30s `unref()` interval + `session.revoked` disconnect). | `phase9.integration.test.ts` (revoked session disconnects connected socket)  | **Fixed** |
| **High**   | Outbox Recovery     | `OutboxEvent` rows with `publishedAt: null` after a Redis outage or worker crash had no durable retry/recovery loop.                                                                                                                                  | Added `recoverPendingOutboxEvents(tenantId, limit)` on `RealtimeGateway` and wired it into `server.ts` recovery cycle.                                | `phase9.integration.test.ts` (unpublished `OutboxEvent` recovered & emitted) | **Fixed** |
| **Medium** | Webhook Concurrency | In `applyInboundMessageWebhook`, `unreadCount` increment ran before `tx.message.create`, so a concurrent duplicate `metaMessageId` `P2002` race could bump `unreadCount`.                                                                             | Moved `unreadCount: { increment: 1 }` and preview update to run only after `tx.message.create` succeeds.                                              | `phase9-worker.test.ts` (duplicate inbound webhook idempotency)              | **Fixed** |
| **Medium** | Frontend Inbox      | Switching conversations rapidly could allow a slower `listMessages`/`getConversation` response to overwrite the newly selected thread, and direct `conversation.assigned`/`closed`/`reopened` events were not patched without `conversation.updated`. | Guarded async callbacks against `selectedConversation()?.id` and handled `conversation.assigned`/`closed`/`reopened` events directly.                 | `inbox.spec.ts`                                                              | **Fixed** |
