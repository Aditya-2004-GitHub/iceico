# Phase 8 Implementation Report: Core WhatsApp Messaging Engine

**Updated:** 2026-12-03

## 1. Architecture Assessment

Phase 8 builds directly on the existing Phase 1–7 modular monolith:

- Reuses `Conversation`, `Message`, `MessageEvent`, `OutboxEvent`, `ConsentRecord`, `WhatsappBusinessAccount`, `PhoneNumber`, and `MessageTemplate` in `prisma/schema.prisma`.
- Reuses `withTenantAndUserContext` / `withTenantContext` (`app_user` RLS) and `requireAuth` + `requireTenant` + `requirePermission` + `requireCsrf`.
- Extends `MetaGraphClient` (`apps/api/src/modules/meta/meta.client.ts`), `meta-webhook.queue.ts`, and `apps/worker/src/worker.ts`.

## 2. Database Models & Migration

Migration `20261203100000_phase8_core_messaging_engine`:

- Extends `MessageStatus` with `PROCESSING` and `CANCELLED`.
- Extends `messages` with `waba_id`, `phone_number_id`, `contact_id`, `purpose`, `template_id`, `template_name`, `template_language`, `idempotency_key`, `failure_code`, `failure_message`, `attempt_count`, `processing_started_at`, `dispatched_at`, `delivered_at`, `read_at`, `failed_at`, `cancelled_at`, composite FKs, and `(tenant_id, idempotency_key)` uniqueness.
- Extends `message_events` with `previous_status`, `source`, `provider_timestamp`, `created_at`, unique `(tenant_id, provider_event_id)`, and `REVOKE UPDATE, DELETE ON TABLE "message_events" FROM app_user`.

## 3. Message Lifecycle, Consent & Ambiguous-Send Strategy

- **Lifecycle**: `QUEUED -> PROCESSING -> SENT -> DELIVERED -> READ` (or `FAILED` / `CANCELLED`). HTTP 200 from Meta stores `wamid` and marks `SENT` (never `DELIVERED` until webhook confirmation).
- **Consent Purpose Mapping**:
  - `whatsapp_marketing`: requires explicit `OPTED_IN`; blocked on `UNKNOWN` or `OPTED_OUT`.
  - `whatsapp_transactional` / `whatsapp_utility`: allowed unless separately `OPTED_OUT`.
  - Re-checked immediately before Meta send in the worker (`CANCELLED` if revoked while queued).
- **Ambiguous Timeout Strategy**: `TimeoutError`/`AbortError` during `POST /{phoneNumberId}/messages` throws `AMBIGUOUS_TIMEOUT` (`UnrecoverableError`) so the worker does not blindly resend and duplicate customer messages.

## 4. Queue, Webhook Status & Rate Controls

- BullMQ `outbound-messages` queue with deterministic `jobId: out-msg-{messageId}`, exponential backoff + jitter (max 5 attempts), `OutboxEvent` persistence, and 60-second recovery for undispatched `QUEUED` and stale `PROCESSING` messages.
- Per-tenant API rate limiter (`MESSAGE_RATE_LIMIT_MAX_PER_MIN`, default 60/min) and worker Redis sliding-bucket rate limiter (`WORKER_TENANT_RATE_MAX_PER_MIN`, default 60/min).
- Webhook `sent`/`delivered`/`read`/`failed` updates advance monotonically (never regressing `READ`) and deduplicate via `(tenant_id, provider_event_id)`; inbound customer messages persist as `INBOUND` with auto-created `UNKNOWN`-consent contacts.

## 5. Implementation Summary (API & Frontend)

- **API (`apps/api/src/modules/messages/`)**:
  - `POST /api/v1/messages/text` (`messages:send`, CSRF, per-tenant rate limiter)
  - `POST /api/v1/messages/template` (`messages:send`, CSRF, per-tenant rate limiter)
  - `GET /api/v1/messages` (`contacts:read`, cursor-paginated with direction/status/type/contactId/date filters)
  - `GET /api/v1/messages/:messageId` (`contacts:read`, message summary + append-only `MessageEvent` timeline)
  - `GET /api/v1/contacts/:contactId/messages` (`contacts:read`, cursor-paginated contact message history)
- **Meta Integration**: `MetaGraphClient.sendTextMessage` and `MetaGraphClient.sendTemplateMessage` (supporting components and `MetaSendError` classification into `PERMANENT`, `TRANSIENT`, `RATE_LIMITED`, and `AMBIGUOUS_TIMEOUT`), plus `apps/worker/src/meta/meta-sender.ts`.
- **Frontend (`apps/web/src/app/features/messages/`)**: Standalone Bootstrap 5 + Font Awesome components (`MessagesListComponent`, `MessageComposeComponent`, `MessageDetailComponent`) wired into `app.routes.ts` and `sidebar.component.ts`.

## 6. Environment and Migration Verification

- **Docker Containers**: `whatsapp-saas-postgres` (`localhost:5433`, healthy) and `whatsapp-saas-redis` (`localhost:6379`, healthy).
- **Prisma Client Generation**: `npm run db:generate` succeeded (`Prisma Client 7.10.1`).
- **Migration Deployment**: `npm run db:migrate:deploy` applied `20261203100000_phase8_core_messaging_engine` cleanly.
- **Migration Status**: `npx prisma migrate status` reported `12 migrations found in prisma/migrations` and `Database schema is up to date!`.
- **Fresh Database Migration Verification**: Applied all 12 migrations cleanly to a temporary database (`whatsapp_saas_phase6_verify`) and dropped it (`FRESH_MIGRATE_DEPLOY_OK`).

## 7. Verification Issues and Fixes

1. **Messages Router Middleware Scoping (`apps/api/src/modules/messages/messages.routes.ts`)**:
   - _Issue_: `router.use(requireAuth, requireTenant)` on the messages router (mounted at `/api/v1`) intercepted subsequent routes including `GET/POST /api/v1/webhooks/meta`, causing `401` on Meta webhook verification and ingestion.
   - _Fix_: Applied `requireAuth, requireTenant` per-route on the five messaging endpoints so `/api/v1/webhooks/meta` remains publicly reachable for Meta webhooks.
2. **Tenant Rate Limiter Key Generator (`apps/api/src/modules/messages/messages.routes.ts`)**:
   - _Issue_: `keyGenerator` fell back to `req.ip`, triggering `express-rate-limit` `ERR_ERL_KEY_GEN_IPV6`.
   - _Fix_: Replaced the `req.ip` fallback with `req.tenant?.tenantId ?? 'anonymous'` (since `requireTenant` runs before the limiter on all outbound routes).
3. **Meta Timeout Error Contract (`apps/api/src/modules/meta/meta.client.ts`)**:
   - _Issue_: `AMBIGUOUS_TIMEOUT` used `'Meta Cloud API request timed out...'`, breaking the existing Phase 5 contract test expecting `'Meta Graph API request timed out'`.
   - _Fix_: Updated the message to `'Meta Graph API request timed out after dispatch; delivery state is ambiguous'`.

## 8. Test Results

| Suite    |               Files |                Tests |
| -------- | ------------------: | -------------------: |
| Database |            2 passed |            14 passed |
| API      | 8 passed, 1 skipped | 34 passed, 1 skipped |
| Worker   |            2 passed |             6 passed |
| Frontend |            6 passed |            19 passed |

- **Skipped test**: `apps/api/src/__tests__/meta.live.test.ts` (1 test) was skipped because `META_RUN_REAL_TESTS` was not enabled.

## 9. Quality Checks

- **Format check (`npm run format:check`)**: PASS
- **Lint (`npm run lint`)**: PASS
- **Typecheck (`npm run typecheck`)**: PASS
- **Production build (`npm run build`)**: PASS
- **Git diff check (`git diff --check`)**: PASS

## 10. External Dependencies and Limitations

- Automated API and worker tests verified outbound Meta sends, error classification, and webhook status/inbound handling using mocked HTTP responses and simulated webhook payloads.
- Live Meta outbound messaging and live webhook callback verification require active Meta WABA credentials (`whatsapp_business_messaging` permission), an approved recipient number, and approved templates.

## 11. Git Status

- **Commit**: `c340d01` (`c340d01856bb2732048b4097cf21c77371c94b36`) — `feat(messaging): complete core WhatsApp messaging engine` (38 files changed, 4749 insertions, 54 deletions)
- **Remote Push**: Pushed to `origin/main` (`2c5a199..c340d01`, local `HEAD` synchronized with `origin/main`)
- **Working Tree**: Clean

## 12. Phase Status

- **Implementation**: Complete
- **Environment verification**: Complete
- **Automated tests**: Passed
- **Security and reliability audit**: Passed (see Section 14)
- **Commit and push**: Complete (`c340d01` on `origin/main`)
- **Phase 9**: Not started

## 13. Dated Progress & History

- **2026-12-03 (Initial Implementation)**: Implemented Phase 8 schema & migration (`20261203100000_phase8_core_messaging_engine`), `MetaGraphClient` text/template send classification, `/api/v1/messages/*` & `/api/v1/contacts/:contactId/messages`, BullMQ `outbound-messages` worker, webhook status/inbound persistence, Angular messaging UI, and tests. Passed formatting, lint, typecheck, build, and `test:web` (`19/19`); DB/API/Worker integration tests blocked while Docker Desktop was offline.
- **2026-12-03 (Environment, Migration & Full Test Verification)**: Started PostgreSQL (`5433`) and Redis (`6379`) containers; deployed Phase 8 migration and verified clean 12-migration deployment. Fixed 3 verification defects (messages router middleware scoping, tenant rate-limiter `keyGenerator`, and `AMBIGUOUS_TIMEOUT` error message prefix). Re-ran and passed all suites (`test:db` 14/14, `test:api` 34/34 with 1 live Meta test skipped, `test:worker` 5/5, `test:web` 19/19) and quality checks.
- **2026-12-03 (Independent Security & Reliability Audit)**: Completed 7-category audit; fixed post-dispatch `AMBIGUOUS_NETWORK` classification, atomic Lua Redis rate-limiter + `DelayedError` deferral, numeric webhook timestamp `provider_event_id` handling, and stale retry recovery; added regression tests; all suites and quality checks passed.
- **2026-12-03 (Final Audit Corrections & Verification)**: Distinguished ambiguous delivery outcomes (`AMBIGUOUS_TIMEOUT`, `AMBIGUOUS_NETWORK`, and stale `PROCESSING` crash recovery without `wamid` -> `WORKER_CRASH_AMBIGUOUS`) from confirmed Meta rejections (`FAILED`) by persisting ambiguous outcomes as `MessageStatus.UNKNOWN` (`failedAt: null`, `failureCode` preserved, automatic retries disabled, no blind manual resend). Normalized `rawStatus.toLowerCase()` in webhook `providerEventId`, added numeric/string timestamp deduplication regression test (`phase8-worker.test.ts`), added `UNKNOWN (Ambiguous)` filter/badge in Angular UI, and verified all suites (`test:db` 14/14, `test:api` 34/34 with 1 live Meta test skipped, `test:worker` 5/5, `test:web` 19/19) and quality checks (`format:check`, `lint`, `typecheck`, `build`, `git diff --check`).
- **2026-12-03 (Final Narrowly Scoped Verification)**: Verified `MessageStatus.UNKNOWN` exists in `prisma/schema.prisma`, `20261128124009_init_core_schema`, `whatsapp_saas_dev` PostgreSQL `pg_enum`, and a fresh temporary database deployed cleanly across all 12 migrations (`whatsapp_saas_phase8_enum_verify`). Hardened `outbound-message.queue.ts` (`acceptedResponse !== null` -> `UNKNOWN` / `META_ACCEPT_PERSIST_FAILED` + `UnrecoverableError`) so a DB persistence failure after Meta acceptance cannot reset to `QUEUED` or retry. Added dedicated worker regression test (`marks message UNKNOWN and never re-queues or resends if worker fails after Meta acceptance before persisting wamid` in `phase8-worker.test.ts`), verified no retry/resend endpoint or UI action exists for `UNKNOWN` messages, and re-verified `test:worker` (`6/6`) and `test:api` (`34/34`, 1 skipped).
- **2026-12-03 (Commit & Push)**: Committed all 38 reviewed Phase 8 files as `c340d01` (`feat(messaging): complete core WhatsApp messaging engine`) and pushed `main` to `origin/main` (`2c5a199..c340d01`).

## 14. Phase 8 Security and Reliability Audit

### Audit Category Verdicts

| Category                                    | Verdict  | Verification Basis                                                                                                                                                   |
| ------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Message Persistence & DB Security        | **PASS** | Inspected schema, `20261203100000` migration SQL, composite FKs, `REVOKE UPDATE, DELETE ON message_events`, and `rls.integration.test.ts` (`14/14`).                 |
| 2. Outbound Delivery & Duplicate Prevention | **PASS** | Inspected outbox/recovery, atomic `updateMany` claim, `AMBIGUOUS_TIMEOUT`/`AMBIGUOUS_NETWORK` non-retry, and `phase8-worker.test.ts` + `phase8.integration.test.ts`. |
| 3. Webhook Processing & Deduplication       | **PASS** | Inspected `meta-webhook.queue.ts` monotonic `STATUS_RANK`, `(tenant_id, provider_event_id)` deduplication, and inbound persistence.                                  |
| 4. Consent & Suppression                    | **PASS** | Inspected two-stage consent checks (`messages.repository.ts` + `outbound-message.queue.ts`); best-effort pre-HTTP check (see Accepted Risk below).                   |
| 5. API Security & Validation                | **PASS** | Inspected per-route `requireAuth`, `requireTenant`, `requirePermission`, `requireCsrf`, Zod schemas, cursor pagination, and zero-PII logs.                           |
| 6. Meta Credential & API Security           | **PASS** | Inspected AES-256-GCM encryption/rotation, `development`/`test`-only test-token fallback, and zero token/body logging.                                               |
| 7. Rate Limiting & Fairness                 | **PASS** | Inspected API `tenantSendLimiter` and worker atomic Lua Redis limiter + `DelayedError` deferral.                                                                     |

### Audit Findings & Corrections

| Severity   | Area           | Finding                                                                                                                                                                                                                                                                                                                                                                                            | Evidence                                                                                                                                                                                  | Correction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Regression Test                                                                                                                                                                                                                                                    | Status            |
| ---------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| **High**   | Worker / Meta  | Post-dispatch socket resets (`ECONNRESET`, `socket hang up`) were classified as `TRANSIENT` and retried, risking duplicate customer sends if Meta already accepted the POST; ambiguous outcomes were also persisted as `FAILED`, making them indistinguishable from confirmed Meta rejections; and a DB persistence failure after Meta acceptance could fall into the transient retry catch block. | `apps/worker/src/meta/meta-sender.ts`, `apps/worker/src/queues/outbound-message.queue.ts`, `apps/api/src/modules/messages/messages.repository.ts`, `apps/web/src/app/features/messages/*` | Classified pre-connect codes (`ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `ENETUNREACH`, `EHOSTUNREACH`) as `TRANSIENT` and post-dispatch timeouts/network interruptions as `AMBIGUOUS_TIMEOUT` / `AMBIGUOUS_NETWORK` (`UnrecoverableError`, no blind retry), persisting them as `MessageStatus.UNKNOWN` (`failedAt: null`, `failureCode` preserved). Tracked `acceptedResponse` in `outbound-message.queue.ts` so post-accept DB persistence failure marks `UNKNOWN` (`META_ACCEPT_PERSIST_FAILED`) + `UnrecoverableError`. Stale `PROCESSING` crash recovery without `wamid` also transitions to `UNKNOWN` (`WORKER_CRASH_AMBIGUOUS`) instead of re-queueing. | `phase8-worker.test.ts` (`msgTimeout` -> `UNKNOWN`, `msgReset` `ECONNRESET` -> `UNKNOWN`, `refusedSender` `ECONNREFUSED` -> `TRANSIENT`, and post-accept DB crash -> `UNKNOWN` + `skipped_idempotent`), `phase8.integration.test.ts` (`staleNoWamid` -> `UNKNOWN`) | **Fixed**         |
| **Medium** | Worker / Redis | Worker rate limiter `INCR` + `EXPIRE` was non-atomic, Redis failure could leave `Message` in `PROCESSING`, and rate-limit deferral burned BullMQ `attempts`.                                                                                                                                                                                                                                       | `apps/worker/src/worker.ts`, `outbound-message.queue.ts`                                                                                                                                  | Replaced with atomic Redis Lua script, wrapped `consume()` in `try/catch` resetting `QUEUED`, and deferred via `RateLimitDeferredError` + `job.moveToDelayed` + `DelayedError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `phase8-worker.test.ts` section 9 (`msgRate` Redis error -> `QUEUED`, `attemptCount: 0`)                                                                                                                                                                           | **Fixed**         |
| **Medium** | API / Outbox   | `recoverTenantOutboundDispatches` only scanned `dispatchedAt: null`, missing `QUEUED` retry rows (`attemptCount > 0`) if Redis lost a delayed job.                                                                                                                                                                                                                                                 | `apps/api/src/modules/messages/messages.repository.ts`                                                                                                                                    | Added `{ attemptCount: { gt: 0 }, updatedAt: { lt: staleCutoff } }` with `metaMessageId: null` guard.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `phase8.integration.test.ts` section 7 (stale `PROCESSING` with/without `wamid`)                                                                                                                                                                                   | **Fixed**         |
| **Low**    | Webhook        | Numeric `status.timestamp` in webhook payload produced empty `tsKey` in `providerEventId`, and mixed-case `status.status` could produce distinct event keys.                                                                                                                                                                                                                                       | `apps/worker/src/queues/meta-webhook.queue.ts` (`applyStatusWebhook`)                                                                                                                     | Handled both `string` and `number` `st['timestamp']` and normalized `rawStatus.toLowerCase()` in `providerEventId`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `phase8-worker.test.ts` section 8 (duplicate status, numeric/string timestamp deduplication & inbound deduplication)                                                                                                                                               | **Fixed**         |
| **Low**    | Consent / Meta | A concurrent opt-out between worker consent recheck and Meta HTTP POST cannot be prevented without holding a DB lock across external HTTP I/O; likewise, if Meta accepts a request and the worker crashes or times out before persisting `wamid`, Meta Cloud API does not provide a synchronous `wamid` lookup by client idempotency key.                                                          | `outbound-message.queue.ts`, `meta-sender.ts`                                                                                                                                             | Documented honestly as best-effort pre-dispatch check and fail-closed `AMBIGUOUS_TIMEOUT`/`AMBIGUOUS_NETWORK` (no blind resend).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Verified pre-dispatch `CANCELLED` in `phase8-worker.test.ts` section 4                                                                                                                                                                                             | **Accepted risk** |
