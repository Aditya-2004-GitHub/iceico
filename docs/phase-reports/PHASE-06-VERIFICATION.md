# Phase 6 Verification Report: Durable Webhook Ingestion

## 1. Overview

Phase 6 implements durable, fail-closed Meta WhatsApp webhook ingestion, tenant resolution, deduplication, BullMQ asynchronous dispatch, recovery of undispatched events, and RLS-enforced worker processing while preserving all Phase 1–5 functionality.

## 2. Ingestion Architecture

1. **Ingress (`POST /api/v1/webhooks/meta`)**:
   - Raw request body is preserved in Express middleware for `X-Hub-Signature-256` HMAC verification against `META_APP_SECRET`.
   - When `ingestDb` is unconfigured, the endpoint fails closed with `503 WEBHOOK_INGEST_NOT_CONFIGURED`.
   - Malformed payloads fail validation with `400`.
   - Validated Meta webhook events are extracted via `extractMetaWebhookEvents` and persisted to `webhook_events` via `MetaWebhookIngestionService.ingestWebhookPayload` using the dedicated `webhook_ingest_user` database connection (`INGEST_DATABASE_URL`).
   - Once persisted, jobs are dispatched to BullMQ queue `meta-webhook-events` (`QUEUE_NAMES.META_WEBHOOK_EVENTS`) with payload `{ webhookEventId, tenantId, provider: 'meta', eventType }`.
   - If Redis/BullMQ is unavailable at ingress time, the event remains durably persisted with `status = PENDING` and `dispatched_at = NULL`, and the webhook still returns HTTP `200` so Meta does not drop or repeatedly fail valid deliveries.

2. **Startup Verification & Lifecycle**:
   - `INGEST_DATABASE_URL` is mandatory in `apps/api/src/config/env.ts`.
   - At API startup (`apps/api/src/server.ts`), `ingestDb` is verified via `verifyRole('webhook_ingest_user')` (alongside `app_user`, `auth_system_user`, and `platform_admin_user`).
   - Graceful shutdown closes `metaWebhookQueue` and disconnects `ingestDb`.

## 3. Event Identity & Deduplication

- `WebhookEvent` (`prisma/schema.prisma`, migration `20261202100000_durable_webhook_ingestion`) adds:
  - `enum WebhookEventStatus`: `PENDING`, `PROCESSING`, `PROCESSED`, `FAILED`, `QUARANTINED`, `DEAD_LETTER`
  - `metaWabaId`, `metaPhoneNumberId`, `eventType`, `eventTimestamp`, `status`, `attemptCount`, `lastError`, `dispatchedAt`
  - Index `@@index([status, dispatchedAt, receivedAt])`
- `(provider, event_key)` uniqueness prevents duplicate persistence. Concurrent or repeated deliveries hitting PostgreSQL `P2002` are handled idempotently without failing the webhook request.

## 4. Tenant Resolution & Quarantine

- Server-side tenant resolution inspects `whatsapp_business_accounts` and `phone_numbers` using `ingestDb`.
- Events with an unknown `phone_number_id` or a WABA/phone tenant mismatch are persisted with `status = QUARANTINED` and are not dispatched to tenant worker processing.

## 5. `webhook_ingest_user` Privileges & RLS

- Migration `20261202100000_durable_webhook_ingestion` updated RLS policies so:
  - `whatsapp_business_accounts` and `phone_numbers` `SELECT` policies permit `CURRENT_USER = 'webhook_ingest_user'`, while `INSERT`, `UPDATE`, and `DELETE` remain strictly scoped to `tenant_id = current_tenant_id`.
  - `webhook_events` `UPDATE` policy permits `(CURRENT_USER = 'app_user' AND tenant_id = current_tenant_id) OR CURRENT_USER IN ('webhook_ingest_user', 'platform_admin_user')`.
- `webhook_ingest_user` has no access to unrelated sensitive tables, cannot delete records, and cannot bypass tenant isolation on write operations.

## 6. Queue Dispatch & Recovery

- `createBullMqWebhookDispatcher` dispatches to `meta-webhook-events` with exponential backoff, bounded 5 attempts, and `enableOfflineQueue: false`.
- `POST /api/v1/platform-admin/webhooks/recover` (`requireAuth`, `requirePlatformAdmin`, `requireCsrf`) calls `recoverPendingDispatches` to re-enqueue `PENDING` events with `dispatched_at = NULL`, and writes an `AuditLog` entry (`platform_admin.webhooks.recovered`).

## 7. Retry, Failure Handling & Worker Processing

- `apps/worker/src/queues/meta-webhook.queue.ts` (`processMetaWebhookJob`, `registerMetaWebhookWorker`) runs inside `runWithWorkerTenantContext(tenantId)` using `app_user` RLS.
- Jobs claim the event atomically via `updateMany` so duplicate/replayed jobs skip safely.
- `message`, `status`, and `other` event types are processed and transitioned to `PROCESSED`.
- Transient errors transition to `FAILED` with sanitized `lastError` (`Bearer [REDACTED]` redaction) for BullMQ retry.
- Invalid or exhausted jobs transition to `DEAD_LETTER` and throw `UnrecoverableError`.

## 8. Operational Monitoring & Known Limitations

- **Monitoring**:
  - API readiness (`/api/v1/ready`) and startup logs verify PostgreSQL roles (`app_user`, `auth_system_user`, `platform_admin_user`, `webhook_ingest_user`) and Redis connectivity.
  - `webhook_events` status distribution (`PENDING`, `PROCESSING`, `PROCESSED`, `FAILED`, `QUARANTINED`, `DEAD_LETTER`) and `dispatched_at IS NULL` indicate backlog or quarantine spikes.
- **Known Limitations**:
  - Downstream Phase 7+ domain workflows (shared inbox UI, campaign execution, chatbot automation, full contact/conversation management) are intentionally out of scope for Phase 6; worker processing currently validates, claims, classifies, and marks events `PROCESSED` as the durable ingestion boundary.

## 9. Verification Results

- **Formatting & Static Checks**:
  - `npm run format` & `npm run format:check`: Passed (`All matched files use Prettier code style!`).
  - `npm run lint`: Passed (0 errors, 0 warnings).
  - `npm run typecheck`: Passed across all workspaces (`shared-config`, `shared-types`, `shared-utils`, `api-contracts`, `database`, `api`, `worker`, `web`).
- **Build**:
  - `npm run build`: Exited with code 0 (`build:packages`, `build:api`, `build:worker`, `build:web`). `apps/web` initial bundle total: `606.37 kB` (warning: `6.37 kB` over `600.00 kB` budget).
- **Test Suites**:
  - `npm run test:db`: `2 passed (2)` files, `12 passed (12)` tests (`database.integration.test.ts` 4 tests, `rls.integration.test.ts` 8 tests).
  - `npm run test:api`: `6 passed | 1 skipped (7)` files, `32 passed | 1 skipped (33)` tests (`meta.live.test.ts` skipped because `META_RUN_REAL_TESTS` is not enabled).
  - `npm run test:worker`: `1 passed (1)` file, `3 passed (3)` tests (`worker.test.ts`).
  - `npm run test:web`: `4 passed (4)` files, `12 passed (12)` tests.
- **Live Runtime & Fresh Migration Verification**:
  - Live API (`node apps/api/dist/server.js`): Established all 4 PostgreSQL connections (`app_user`, `auth_system_user`, `platform_admin_user`, `webhook_ingest_user`), `GET /api/v1/health` returned `200`, `GET /api/v1/ready` returned `200` (`postgres` up in `4ms`, `redis` up in `13ms`), and exited cleanly on `SIGTERM`.
  - Live Worker (`node apps/worker/dist/worker.js`): Established PostgreSQL connection, connected to Redis (`PONG`, concurrency `5`), and exited cleanly on `SIGTERM`.
  - Fresh Migration (`npx prisma migrate deploy` on temporary `whatsapp_saas_phase6_verify` database): Applied all 8 migrations including `20261202100000_durable_webhook_ingestion` cleanly, then dropped the temporary database.
