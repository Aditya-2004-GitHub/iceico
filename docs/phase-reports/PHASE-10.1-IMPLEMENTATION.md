# Phase 10.1 Implementation Report: Campaign Database Architecture and APIs

**Updated:** 2026-12-04

## 1. Architecture Decisions

Phase 10.1 establishes the database schema, tenant-isolated REST APIs, and RBAC permissions for bulk WhatsApp campaigns while deferring actual bulk dispatch, scheduling workers, and Meta sending to Phase 10.2+:

- **Reuses existing core tables**: Extends the existing `Campaign` and `CampaignRecipient` models in `prisma/schema.prisma` rather than creating duplicate tables, and links to existing `Tenant`, `TenantMembership`, `MessageTemplate`, `Contact`, and `Message` models via composite `(tenant_id, ...)` foreign keys.
- **Dynamic campaign statistics**: `GET /api/v1/campaigns/:campaignId/stats` computes recipient counts dynamically via PostgreSQL `GROUP BY status` on `campaign_recipients` rather than maintaining denormalized counters that could drift under concurrent worker updates.
- **No bulk sending in Phase 10.1**: No BullMQ campaign dispatch, no Meta Cloud API calls, and no frontend campaign UI were added.

## 2. Database Schema & Migration

Migration `20261204120000_phase10_1_campaign_architecture`:

- **New Enum**: `CampaignType` (`BROADCAST`, `SCHEDULED`).
- **Extended Enums**:
  - `CampaignStatus`: added `QUEUED`, `CANCELLED`.
  - `CampaignRecipientStatus`: added `PROCESSING`, `UNKNOWN`, `CANCELLED`.
- **`campaigns` updates**:
  - Made `template_id` nullable for draft creation before template selection.
  - Added `description` (`VARCHAR(500)`), `campaign_type` (`CampaignType`, default `BROADCAST`), `config_json` (`JSONB`, default `{}`), `started_at`, `completed_at`, `cancelled_at`, and `updated_by_user_id` (`UUID`, composite FK to `tenant_memberships(tenant_id, user_id)`).
  - Added index `(tenant_id, created_at DESC)`.
- **`campaign_recipients` updates**:
  - Added `failure_message` (`VARCHAR(500)`), `queued_at`, `sent_at`, `delivered_at`, `read_at`, and `failed_at`.
  - Preserved `@@unique([campaignId, contactId])` so a contact cannot be added twice to the same campaign.

## 3. RLS & Tenant Isolation

- Both `campaigns` and `campaign_recipients` remain protected by PostgreSQL Row-Level Security (`app_user` role, `withTenantContext` / `withTenantAndUserContext`).
- Composite foreign keys `(tenant_id, template_id)`, `(tenant_id, campaign_id)`, `(tenant_id, contact_id)`, `(tenant_id, message_id)`, `(tenant_id, created_by_user_id)`, and `(tenant_id, updated_by_user_id)` prevent cross-tenant associations at the database layer.
- `tenantId` is derived strictly from the authenticated session and active membership (`req.tenant.tenantId`), never from client input.

## 4. API Endpoints & Permissions

Mounted at `/api/v1/campaigns`:

| Method & Path                                  | Permission        | CSRF | Behavior                                                                                                                                   |
| :--------------------------------------------- | :---------------- | :--- | :----------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/campaigns`                       | `campaigns:write` | Yes  | Create `DRAFT` campaign (`templateId` optional, validated in same tenant if provided); writes `campaign.created` `AuditLog`.               |
| `GET /api/v1/campaigns`                        | `campaigns:read`  | No   | Cursor-paginated list with `search` (`name`/`description`) and `status` filter.                                                            |
| `GET /api/v1/campaigns/:campaignId`            | `campaigns:read`  | No   | Retrieve tenant-scoped campaign details.                                                                                                   |
| `PATCH /api/v1/campaigns/:campaignId`          | `campaigns:write` | Yes  | Edit `DRAFT` campaign fields; enforce valid status transitions (`DRAFT -> SCHEDULED` requires `APPROVED` template + future `scheduledAt`). |
| `DELETE /api/v1/campaigns/:campaignId`         | `campaigns:write` | Yes  | Delete only `DRAFT` campaigns with `0` recipient records; writes `campaign.deleted` `AuditLog`.                                            |
| `GET /api/v1/campaigns/:campaignId/recipients` | `campaigns:read`  | No   | Cursor-paginated recipient snapshot list with `status` filter.                                                                             |
| `GET /api/v1/campaigns/:campaignId/stats`      | `campaigns:read`  | No   | Accurate recipient counts grouped by `CampaignRecipientStatus`.                                                                            |

**Permission Matrix**:

- Added `campaigns:read` and `campaigns:write` to `permissions`, seeded in `packages/database/src/seed.ts` and `20261204120000_phase10_1_campaign_architecture`, and granted to the `Tenant Owner` system role (not granted implicitly to `Agent` or other roles).

## 5. Campaign Lifecycle & Transitions

- Allowed transitions enforced in `CampaignsRepository`:
  - `DRAFT` -> `DRAFT`, `SCHEDULED`, `CANCELLED`
  - `SCHEDULED` -> `SCHEDULED`, `QUEUED`, `CANCELLED`
  - `QUEUED` -> `QUEUED`, `RUNNING`, `CANCELLED`, `FAILED`
  - `RUNNING` -> `RUNNING`, `PAUSED`, `COMPLETED`, `CANCELLED`, `FAILED`
  - `PAUSED` -> `PAUSED`, `RUNNING`, `CANCELLED`
  - Terminal (`COMPLETED`, `CANCELLED`, `CANCELED`, `FAILED`) -> self only.
- Future Phase 10.2+ recipient synchronization will map outbound `MessageStatus` updates (`SENT`, `DELIVERED`, `READ`, `FAILED`, `UNKNOWN`, `CANCELLED`) back to `CampaignRecipient.status` and lifecycle timestamps while revalidating marketing consent (`OPTED_IN` required; `UNKNOWN` and `OPTED_OUT` skipped) immediately before dispatch.

## 6. Known Limitations & Deferred Work (Phase 10.2+)

- Audience materialization from contacts/groups into `campaign_recipients`.
- BullMQ campaign scheduler and throttled bulk dispatch workers.
- Marketing consent revalidation at send time and pause/resume/cancel worker coordination.
- Angular Campaign management and analytics UI.

## 7. Audit Findings & Corrections Applied

| Severity   | Finding                                                                                                                                      | Correction Applied                                                                                                                                                                                                                                         | Regression Test                                                                                                      |
| :--------- | :------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------- |
| **High**   | Public `PATCH /api/v1/campaigns/:campaignId` allowed internal worker/dispatch states (`QUEUED`, `RUNNING`, `PAUSED`, `COMPLETED`, `FAILED`). | Restricted `updateCampaignSchema` to `DRAFT \| SCHEDULED \| CANCELLED` and separated `PUBLIC_CAMPAIGN_STATUS_TRANSITIONS` (`DRAFT -> DRAFT \| SCHEDULED \| CANCELLED`, `SCHEDULED -> SCHEDULED \| CANCELLED`) from `INTERNAL_CAMPAIGN_STATUS_TRANSITIONS`. | `phase10-1.integration.test.ts` (rejects `QUEUED`, `RUNNING`, `PAUSED`, `COMPLETED`, `FAILED`, `UNKNOWN` with `400`) |
| **Medium** | Concurrent `PATCH` transitions could race under `READ COMMITTED`.                                                                            | Added `SELECT ... FOR UPDATE` row locking inside `withTenantAndUserContext` plus conditional `updateMany` (`where: { id, tenantId, status: existing.status }`).                                                                                            | `phase10-1.integration.test.ts` (concurrent `Promise.all` `CANCELLED` vs `SCHEDULED` race)                           |
| **Low**    | `POST` and `DRAFT` `PATCH` accepted past `scheduledAt` timestamps.                                                                           | Enforced `scheduledAt > now` whenever `scheduledAt` is non-null on `createCampaign` and `updateCampaign`, while preserving `scheduledAt: null` clearing.                                                                                                   | `phase10-1.integration.test.ts` (past create, past update, valid future, clear `null`)                               |
| **Low**    | Legacy `CANCELED` vs canonical `CANCELLED` naming mismatch.                                                                                  | Kept `CANCELLED` as canonical API status, normalized `CANCELED -> CANCELLED` in `toCampaignDto`, included `CANCELED` in `?status=CANCELLED` list filter, and deprecated `CANCELED` in `schema.prisma`.                                                     | `phase10-1.integration.test.ts` (legacy `CANCELED` record listing & stats)                                           |

