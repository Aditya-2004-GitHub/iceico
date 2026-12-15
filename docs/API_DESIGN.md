# API Design Strategy

## 1. General Conventions

- **Base Path**: `/api/v1`
- **Documentation**: **OpenAPI 3.1** specification (`docs/API_SPECIFICATION.yaml`) maintained alongside route/Zod schema definitions.
- **Validation**: All request params, query strings, headers, and JSON bodies are validated with **Zod** in route middleware before reaching controllers.
- **Idempotency**: Write endpoints that trigger external side effects (e.g., `POST /messages`, `POST /campaigns/:id/schedule`) support an `Idempotency-Key` header backed by `idempotency_keys(tenant_id, key)`.

---

## 2. Standard Response Envelopes

### Success Envelope

```json
{
  "success": true,
  "data": {},
  "meta": {
    "requestId": "req_01J..."
  }
}
```

### Error Envelope

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": []
  },
  "meta": {
    "requestId": "req_01J..."
  }
}
```

Standard error codes include `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `VALIDATION_ERROR`, `CONFLICT`, `RATE_LIMITED`, `CONSENT_REQUIRED`, `WINDOW_CLOSED`, and `INTERNAL_ERROR`. Internal stack traces and secrets are never exposed in responses.

---

## 3. Pagination & Filtering

- **Cursor Pagination**: Mandatory for high-volume, append-heavy resources (`messages`, `message_events`, `conversations`, `webhook_deliveries`, `audit_logs`).
- **Page-Based Pagination**: Permitted only for smaller administrative lists (`tenants`, `roles`, `plans`, `templates`, `api_keys`).

---

## 4. Planned Endpoint Groups

| Area                    | Example Endpoints                                                                                                                                                                                                                                                                                                                                                                                        | Auth Mechanism                                                    |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| **Health**              | `GET /health/live`, `GET /health/ready`                                                                                                                                                                                                                                                                                                                                                                  | Public (no secrets exposed)                                       |
| **Auth**                | `POST /auth/register`, `/login`, `/refresh`, `/logout`, `/verify-email`, `/forgot-password`, `/reset-password`; `GET /auth/me`                                                                                                                                                                                                                                                                           | Public / Session Cookie                                           |
| **Tenants**             | `GET/POST /tenants`, `GET/PATCH /tenants/:tenantId`, `POST /tenants/switch`                                                                                                                                                                                                                                                                                                                              | Session Cookie + RBAC                                             |
| **Team & RBAC**         | `GET/POST /members`, `POST /members/:id/invite`, `PATCH /members/:id/role`, `GET /roles`                                                                                                                                                                                                                                                                                                                 | Session Cookie + RBAC                                             |
| **WhatsApp Onboarding** | `GET /meta/embedded-signup/config`, `POST /meta/embedded-signup/session`, `POST /meta/embedded-signup/callback`, `GET /meta/assets`, `DELETE /meta/assets/:wabaId`, `POST /meta/admin/diagnostics`                                                                                                                                                                                                       | Session Cookie + RBAC / Platform Admin + CSRF                     |
| **WhatsApp Accounts**   | `GET /whatsapp/accounts`, `POST /whatsapp/accounts/:id/sync`, `DELETE /whatsapp/accounts/:id`                                                                                                                                                                                                                                                                                                            | Session Cookie + RBAC                                             |
| **Contacts & Consent**  | `GET/POST /contacts`, `GET/PATCH/DELETE /contacts/:id`, `POST /contacts/import`, `POST /contacts/:id/consent`                                                                                                                                                                                                                                                                                            | Session / API Key                                                 |
| **Templates**           | `GET/POST /templates`, `POST /templates/:id/submit`, `POST /templates/sync`                                                                                                                                                                                                                                                                                                                              | Session / API Key                                                 |
| **Messaging**           | `POST /messages` (returns `202 Accepted`), `GET /messages`, `GET /messages/:id`, `POST /messages/:id/retry`                                                                                                                                                                                                                                                                                              | Session / API Key                                                 |
| **Shared Inbox**        | `GET /conversations`, `GET /conversations/:id`, `POST /conversations/:id/reply`, `PATCH /conversations/:id/assign`                                                                                                                                                                                                                                                                                       | Session Cookie + RBAC                                             |
| **Campaigns**           | `GET/POST /campaigns`, `POST /campaigns/:id/preview`, `/schedule`, `/pause`, `/resume`, `/cancel`                                                                                                                                                                                                                                                                                                        | Session Cookie + RBAC                                             |
| **Automations**         | `GET/POST/PATCH/DELETE /automations`, `GET /automations/:id/runs`                                                                                                                                                                                                                                                                                                                                        | Session Cookie + RBAC                                             |
| **Developer Portal**    | `GET/POST/DELETE /developer/api-keys`, `GET/POST/PATCH/DELETE /developer/webhooks`, `POST /developer/webhooks/:id/replay`                                                                                                                                                                                                                                                                                | Session Cookie + RBAC                                             |
| **Usage & Billing**     | `GET /usage`, `GET /billing/subscription`, `POST /billing/checkout`, `POST /webhooks/billing`                                                                                                                                                                                                                                                                                                            | Session / Provider Sig                                            |
| **Platform Admin**      | `GET /platform-admin/overview`, `GET /platform-admin/tenants`, `GET /platform-admin/tenants/:tenantId`, `PATCH /platform-admin/tenants/:tenantId/status`, `GET /platform-admin/tenants/:tenantId/memberships`, `PATCH /platform-admin/tenants/:tenantId/memberships/:membershipId/status`, `DELETE /platform-admin/tenants/:tenantId/memberships/:membershipId`, `POST /platform-admin/webhooks/recover` | Session Cookie + `isPlatformAdmin` + CSRF + `platform_admin_user` |
| **Meta Webhooks**       | `GET /webhooks/meta` (verify), `POST /webhooks/meta` (events)                                                                                                                                                                                                                                                                                                                                            | Meta Verify Token / HMAC                                          |

## Phase 7 Endpoints: Contacts, Consent, Groups & Templates

- `GET /api/v1/contacts` (`contacts:read`) — Paginated contact list with search, status (`active|archived|all`), `consentStatus`, and `groupId` filters.
- `POST /api/v1/contacts` (`contacts:write`, CSRF) — Create contact with normalized E.164 phone; initial consent is always `UNKNOWN`.
- `GET /api/v1/contacts/:contactId` (`contacts:read`) — Contact details, consent history, and marketing/transactional suppression check.
- `PATCH /api/v1/contacts/:contactId` (`contacts:write`, CSRF) — Update contact profile fields.
- `POST /api/v1/contacts/:contactId/archive` & `/restore` (`contacts:write`, CSRF) — Soft archive/restore contact.
- `POST /api/v1/contacts/:contactId/consent` (`contacts:write`, CSRF) — Record explicit `OPTED_IN` or `OPTED_OUT` consent with idempotency and append-only `ConsentRecord`.
- `GET /api/v1/contacts/:contactId/consent` & `/suppression` (`contacts:read`) — View consent history and suppression policy evaluation.
- `POST /api/v1/contacts/import` (`contacts:write`, CSRF, rate-limited) — CSV validation (`dryRun: true`) and batch import (`UNKNOWN` consent).
- `GET /api/v1/contacts/export` (`contacts:write`, rate-limited) — Authorized CSV export with formula-injection neutralization.
- `GET/POST /api/v1/groups`, `GET/PATCH /api/v1/groups/:groupId`, `POST /api/v1/groups/:groupId/archive|restore`, `GET/POST /api/v1/groups/:groupId/members`, `DELETE /api/v1/groups/:groupId/members/:contactId` — Tenant-scoped contact groups and membership management.
- `GET /api/v1/templates` (`templates:read`) — List synced Meta templates filtered by `wabaId`, `language`, `category`, `status`, and `search`.
- `POST /api/v1/templates/sync` (`tenants:manage`, CSRF, rate-limited) — Synchronize templates from the tenant's connected Meta WABA with cursor pagination.

## Phase 8 Endpoints: Core WhatsApp Messaging

- `POST /api/v1/messages/text` (`messages:send`, CSRF, per-tenant rate-limited) — Queue an outbound text message with purpose-specific consent & idempotency.
- `POST /api/v1/messages/template` (`messages:send`, CSRF, per-tenant rate-limited) — Queue an outbound approved template message.
- `POST /api/v1/messages/media` (`messages:send`, CSRF, per-tenant rate-limited) — Queue an outbound direct media message (`IMAGE` | `DOCUMENT` | `VIDEO`) referencing a tenant-owned `READY` `MediaAsset` within the 24-hour customer service window, using `lockActiveMediaAssetForAttachment()` (`SELECT ... FOR SHARE`) and `Idempotency-Key` support.
- `GET /api/v1/messages` (`contacts:read`) — Cursor-paginated tenant message history with direction, status, type, contactId, and date range filters.
- `GET /api/v1/messages/:messageId` (`contacts:read`) — Message details and append-only `MessageEvent` timeline.
- `GET /api/v1/contacts/:contactId/messages` (`contacts:read`) — Cursor-paginated message history for a specific contact.

## Phase 9 Endpoints: Shared Inbox & Realtime

- `GET /api/v1/conversations` (`contacts:read`) — Cursor-paginated tenant conversation list with search, status, assignment (`all`/`mine`/`unassigned`/`assigned`), `unreadOnly` filters, and `unreadConversations` count.
- `GET /api/v1/conversations/members` (`contacts:read`) — Active workspace members eligible for conversation assignment.
- `GET /api/v1/conversations/:conversationId` (`contacts:read`) — Conversation summary with contact and assignee metadata.
- `GET /api/v1/conversations/:conversationId/messages` (`contacts:read`) — Cursor-paginated chronological message history for a conversation.
- `PATCH /api/v1/conversations/:conversationId/assignment` (`messages:send`, CSRF) — Assign, reassign, or unassign a conversation to an active tenant member (with audit log & `OutboxEvent`).
- `PATCH /api/v1/conversations/:conversationId/status` (`messages:send`, CSRF) — Open, close, resolve, or mark pending a conversation (with audit log & `OutboxEvent`).
- `POST /api/v1/conversations/:conversationId/read` (`contacts:read`, CSRF) — Reset `unread_count` to `0` and emit `conversation.unread.updated`.

## Phase 10.1 & 10.2 Endpoints: Campaigns & Audience Snapshots

- `POST /api/v1/campaigns` (`campaigns:write`, CSRF) — Create a `DRAFT` campaign (`templateId` optional).
- `GET /api/v1/campaigns` (`campaigns:read`) — Cursor-paginated campaign list with `search` and `status` filters.
- `GET /api/v1/campaigns/:campaignId` (`campaigns:read`) — Retrieve campaign details.
- `PATCH /api/v1/campaigns/:campaignId` (`campaigns:write`, CSRF) — Update `DRAFT` campaign fields and allowed user status transitions (`DRAFT`, `SCHEDULED`, `CANCELLED`).
- `DELETE /api/v1/campaigns/:campaignId` (`campaigns:write`, CSRF) — Delete an unmaterialized `DRAFT` campaign.
- `GET /api/v1/campaigns/:campaignId/recipients` (`campaigns:read`) — Cursor-paginated materialized recipient snapshots (`snapshot` is authoritative frozen campaign data; `liveContact` contains current `contacts` row metadata for UI convenience).
- `GET /api/v1/campaigns/:campaignId/stats` (`campaigns:read`) — Recipient counts grouped by status.
- `POST /api/v1/campaigns/:campaignId/audience/preview` (`campaigns:read`, CSRF) — Dry-run audience selection counts across contact groups using Phase 7 marketing consent rules (`whatsapp_marketing` / `all` `ConsentRecord` history with `Contact.consentStatus` fallback).
- `POST /api/v1/campaigns/:campaignId/audience/materialize` (`campaigns:write`, CSRF) — Materialize immutable recipient snapshots and exclusions in durable bounded-batch transactions with lease ownership (`409` while active lease is held; recoverable on `FAILED` or expired lease).
- `GET /api/v1/campaigns/:campaignId/audience` (`campaigns:read`) — Retrieve materialization status, timestamp, active lease expiry (`materializationLeaseExpiresAt`), failure reason (`materializationError`), and summary counts.
- `GET /api/v1/campaigns/:campaignId/exclusions` (`campaigns:read`) — Cursor-paginated excluded contacts and reasons (mutually exclusive with `campaign_recipients` per campaign).

## Phase 10.4.2 Endpoints: Durable Campaign Dispatch Preparation (Non-Sending)

- `POST /api/v1/campaigns/:campaignId/dispatch` (`campaigns:write`, CSRF) — Validate materialized audience and template compatibility (`409` if unmaterialized, `422` if template missing/unapproved/unsupported media header/incomplete variable bindings), transition `DRAFT`/`SCHEDULED` to `QUEUED` (workers transition it to `RUNNING`) with durable `dispatchEnqueuedAt` and `dispatchGeneration` fencing, and enqueue a non-sending BullMQ `campaign-dispatch` job (`202 Accepted`; idempotent if already `RUNNING` or prepared). Workers prepare `PENDING` recipients into `QUEUED` (with `messageId = NULL`) or `SKIPPED` in bounded keyset batches and set `dispatchPreparedAt` when complete without creating `Message` rows or sending via Meta.

## Media Storage & Access Endpoints (Phase 3)

All media endpoints require `requireAuth` (JWT cookie) + `requireTenant` (PostgreSQL `FORCE RLS` via `app_user`); mutation routes (`POST`, `DELETE`) also require `requireCsrf` (`X-CSRF-Token`).

- `POST /api/v1/media/upload` (`messages:send`, CSRF, tenant rate-limited) — Accepts `multipart/form-data` with a single `file` field and `mediaType` (`IMAGE` | `DOCUMENT` | `VIDEO`). Validates file signature/container via `file-type`, declared MIME vs detected MIME (`415` on spoofing/unsupported types), extension match (`422`), and per-type size limits (`IMAGE`: `image/jpeg`, `image/png` up to 5 MB; `DOCUMENT`: `application/pdf` up to 100 MB; `VIDEO`: `video/mp4`, `video/3gpp` up to 16 MB; `413` on oversized uploads). Computes SHA-256 checksum while streaming from bounded disk temp storage to private S3/MinIO, cleans up temporary files and orphaned objects on DB errors, and returns `201 Created` with safe `mediaAsset` metadata (`id`, `mediaType`, `origin`, `mimeType`, `originalFilename`, `fileSize`, `checksumSha256`, `processingStatus`, `scanStatus`, `createdAt`; never `storageKey`).
- `GET /api/v1/media/:mediaId` (`contacts:read`) — Returns safe `MediaAsset` metadata (`200 OK`, excluding soft-deleted and cross-tenant assets with `404`).
- `GET /api/v1/media/:mediaId/content` (`contacts:read`) — Streams validated `READY` media content directly through `MediaStorageService` without memory buffering. Supports HTTP `Range` requests (`200 OK`, `206 Partial Content` with `Content-Range` & `Content-Length`, `416 Range Not Satisfiable`), enforces malware scan status (`403 MEDIA_BLOCKED` on `INFECTED`; when `MEDIA_MALWARE_SCAN_ENABLED=true`, requires `CLEAN` and rejects `PENDING` with `409 MEDIA_SCAN_PENDING` and `SKIPPED` with `403 MEDIA_SCAN_REQUIRED`), sets `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, `Accept-Ranges: bytes`, and safe `Content-Disposition` (`attachment` for PDF documents, `inline` for validated images/videos).
- `DELETE /api/v1/media/:mediaId` (`messages:send`, CSRF) — Transactionally acquires a `FOR UPDATE` row lock on `media_assets`, checks for active `Message` or `Campaign` references (`409` if referenced), and soft-deletes (`deletedAt`) the `MediaAsset` (`200 OK`, `404` if missing or cross-tenant). Phase 4+ attachment transactions must acquire `lockActiveMediaAssetForAttachment()` (`SELECT ... FOR SHARE`) on `media_assets` before inserting/updating referencing rows so attachment and deletion serialize cleanly.

## Outbound Direct Media Messaging (Phase 4)

- `POST /api/v1/messages/media` (`messages:send`, CSRF, tenant send rate-limited) — Accepts `{ contactId, phoneNumberId?, mediaAssetId, caption?, purpose?, idempotencyKey? }`. Validates contact existence, purpose-specific consent (`whatsapp_transactional` or `whatsapp_marketing`), connected phone number/WABA, an active 24-hour customer service window (`INBOUND` message within 24 hours; returns `422 CUSTOMER_SERVICE_WINDOW_EXPIRED` otherwise), and acquires `lockActiveMediaAssetForAttachment()` (`SELECT ... FOR SHARE`) on `media_assets` before inserting the `QUEUED` `Message` (`IMAGE` | `DOCUMENT` | `VIDEO`) and `OutboxEvent` records. Returns `202 Accepted` (`200 OK` on idempotent replay).
- **Worker Dispatch & Caching**: The outbound worker checks `MediaAssetMetaUpload` for `(tenantId, mediaAssetId, phoneNumberId)` with non-expired `expiresAt`. On cache miss/expiry, it streams the object from `MediaStorageService.getObjectStream()` directly to `POST /{PHONE_NUMBER_ID}/media` without buffering the whole file in memory, caches the returned `metaMediaId` in `MediaAssetMetaUpload` (30-day TTL), and sends the media message via `POST /{PHONE_NUMBER_ID}/messages` (`image` | `document` | `video`).
