# Independent Comprehensive Audit: Phase 10.4.2 (Durable Campaign Dispatch Engine — Strictly Non-Sending)

## 1. Executive Summary

An independent, source-code-level audit was conducted on the Phase 10.4.2 implementation in `Aditya-2004-GitHub/iceico` against the approved Phase 10.4.1 architecture (`docs/phase-reports/PHASE-10.4.1-ARCHITECTURE.md`) and all security, database, concurrency, lifecycle, and strict non-sending requirements.

- **Strict non-sending guarantee:** **PROVEN.** No Phase 10.4.2 API, worker, continuation, or recovery path creates `Message` rows, enqueues `outbound-messages`, invokes `MetaGraphClient` / `WorkerMetaSender`, or decrypts WABA credentials. Phase 8 `recoverTenantOutboundDispatches` operates strictly on `messages` rows and never reads `campaign_recipients`.
- **Database & migration:** Forward-only migration `20261205120000_phase10_4_2_campaign_dispatch` matches `prisma/schema.prisma`, preserves RLS and tenant composite keys, uses PostgreSQL `NULLS DISTINCT` semantics on `(tenant_id, message_id)`, and provides matching indexes for recovery and keyset batching.
- **Lease ownership, generation fencing & tenant isolation:** Claim, batch execution, and recovery use PostgreSQL `FOR UPDATE` row locks inside tenant-scoped RLS transactions (`withTenantContext` / `withTenantAndUserContext`), with atomic ownership + generation checks before committing recipient updates or finalization.
- **No CRITICAL or HIGH findings** were identified. Three **MEDIUM/LOW** findings are recorded (one test-coverage gap and two minor implementation/operational improvements).

---

## 2. Final Verdict

**APPROVED WITH MINOR FINDINGS**

- **CRITICAL findings:** 0
- **HIGH findings:** 0
- **MEDIUM findings:** 1 (`F3` — test coverage gaps for concurrent dispatch/claim races and `ConsentRecord` history in Phase 10.4.2-specific specs)
- **LOW findings:** 2 (`F1` — redundant enqueue on idempotent re-dispatch; `F2` — campaign recovery nested under `messagesRecoveryRepo && outboundMessageQueue` guard in `server.ts`)

Phase 10.4.2 is safe to proceed to Phase 10.4.3.

---

## 3. Architecture Compliance Matrix

| Requirement                                                 | Status    | Evidence                                                                                       |
| ----------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------- |
| Dedicated `campaign-dispatch` BullMQ queue                  | Compliant | `packages/shared-config/src/index.ts`, `campaigns.dispatcher.ts`, `campaign-dispatch.queue.ts` |
| Non-sending preparation (`QUEUED`, `messageId = NULL`)      | Compliant | `campaign-dispatch.queue.ts:259-272`                                                           |
| Campaign stays `RUNNING` with `dispatchPreparedAt`          | Compliant | `campaign-dispatch.queue.ts:297-304`                                                           |
| `POST /api/v1/campaigns/:campaignId/dispatch` (`202`)       | Compliant | `campaigns.routes.ts:133-140`, `campaigns.controller.ts:162-176`                               |
| Row-locked precondition validation (`409`/`422`/`404`)      | Compliant | `campaigns.repository.ts:1330-1447`                                                            |
| Lease ownership (`30s`) & `dispatchGeneration` fencing      | Compliant | `campaign-dispatch.queue.ts:66-162`, `campaigns.repository.ts:1504-1540`                       |
| Bounded keyset pagination (`id > cursorId`)                 | Compliant | `campaign-dispatch.queue.ts:166-175, 275-293`                                                  |
| Live marketing consent & archive recheck                    | Compliant | `campaign-dispatch.queue.ts:197-257`, `packages/shared-utils/src/index.ts:32-55`               |
| Recovery sweep for un-enqueued `QUEUED` & expired `RUNNING` | Compliant | `campaigns.repository.ts:1469-1591`, `apps/api/src/server.ts:133-141`                          |
| Deterministic generation + cursor BullMQ job IDs            | Compliant | `campaigns.dispatcher.ts:11-18`, `campaign-dispatch.queue.ts:41-48`                            |

---

## 4. Strict Non-Sending Verification

**Conclusion: PROVEN.**

1. **API dispatch path (`campaigns.controller.ts:162-176` → `campaigns.service.ts:84-138` → `campaigns.repository.ts:1330-1467` → `campaigns.dispatcher.ts:20-73`):** Only updates `campaigns` (`QUEUED`, `dispatchGeneration`, `dispatchEnqueuedAt`), writes `audit_logs`, and adds a job to `QUEUE_NAMES.CAMPAIGN_DISPATCH` (`'campaign-dispatch'`). Zero imports or calls to `MessagesRepository`, `outboundMessageDispatcher`, or `MetaGraphClient`.
2. **Worker processor (`apps/worker/src/queues/campaign-dispatch.queue.ts:1-402`):** Imports only `@whatsapp-saas/database`, `@whatsapp-saas/shared-config`, `@whatsapp-saas/shared-types`, `@whatsapp-saas/shared-utils`, `bullmq`, and `bootstrap.queue.ts`. Zero references to `Message`, `outbound-messages`, `WorkerMetaSender`, or WABA credential decryption.
3. **Continuation jobs (`campaign-dispatch.queue.ts:314-326, 352-373`):** Enqueue exclusively onto `QUEUE_NAMES.CAMPAIGN_DISPATCH`.
4. **API recovery sweep (`campaigns.repository.ts:1469-1591` & `server.ts:133-141`):** `recoverTenantCampaignDispatches` enqueues exclusively onto `campaignDispatchQueue.dispatcher` (`QUEUE_NAMES.CAMPAIGN_DISPATCH`).
5. **Phase 8 isolation (`apps/api/src/modules/messages/messages.repository.ts:686-790`):** `recoverTenantOutboundDispatches` queries `tx.message.findMany({ where: { tenantId, direction: OUTBOUND, status: PROCESSING | QUEUED, ... } })` and never reads `campaign_recipients`. Prepared `CampaignRecipient` rows (`status = QUEUED`, `messageId = NULL`) are completely invisible to Phase 8 outbound recovery and `outboundMessageWorker`.
6. **Verified by tests:** Both `phase10-4-2.integration.test.ts:397-408` and `phase10-4-2-worker.test.ts:221-223` assert `message.count === msgBefore` and `outboundEnqueueMock` not called.

---

## 5. Database and Migration Findings

- **Migration (`prisma/migrations/20261205120000_phase10_4_2_campaign_dispatch/migration.sql`):**
  - Forward-only (`ALTER TABLE "campaigns" ADD COLUMN IF NOT EXISTS ...`, `CREATE INDEX IF NOT EXISTS ...`, `CREATE UNIQUE INDEX IF NOT EXISTS ...`).
  - Matches `prisma/schema.prisma` (`pausedAt`, `dispatchOwnerId`, `dispatchGeneration @default(0)`, `dispatchLeaseExpiresAt`, `dispatchEnqueuedAt`, `dispatchPreparedAt`, `dispatchError`).
  - Nullable composite unique index `campaign_recipients_tenant_id_message_id_key` on `("tenant_id", "message_id")` uses PostgreSQL's default `NULLS DISTINCT` behavior, allowing multiple `NULL` `message_id` values per tenant while preventing duplicate non-null `(tenant_id, message_id)` bindings.
  - `campaigns_status_dispatch_lease_expires_at_idx` aligns with `recoverTenantCampaignDispatches` (`WHERE tenant_id = ... AND status = 'RUNNING' AND dispatch_prepared_at IS NULL AND dispatch_lease_expires_at <= now ORDER BY dispatch_lease_expires_at, id`).
  - `campaign_recipients_tenant_id_campaign_id_status_id_idx` aligns with `processCampaignDispatchJob` (`WHERE tenant_id = ... AND campaign_id = ... AND status = 'PENDING' AND message_id IS NULL AND id > cursorId ORDER BY id ASC`).
  - `npm run db:migrate:status` reports `19 migrations found` and `Database schema is up to date!`.

---

## 6. API and Authorization Findings

- `POST /api/v1/campaigns/:campaignId/dispatch` (`apps/api/src/modules/campaigns/campaigns.routes.ts:133-140`):
  - Enforces `requireAuth`, `requireTenant` (from `router.use` at line 44), `requirePermission('campaigns:write')`, `requireCsrf`, `validateParams(campaignIdParamSchema)`, and `validateBody(dispatchCampaignSchema)` (`batchSize` optional int `10..500`, default `100`).
  - `requestCampaignDispatch` (`campaigns.repository.ts:1340-1446`) executes inside `db.withTenantAndUserContext` with `SELECT id FROM campaigns WHERE id = ... AND tenant_id = ... FOR UPDATE`, preventing concurrent dispatch races and returning `404` for cross-tenant IDs.
  - Validates `DRAFT`/`SCHEDULED` status (`409`), `materializationStatus === COMPLETED` (`409`), template existence and `APPROVED` status (`422`), non-`TEXT` header formats (`422`), dynamic URL button parameters (`422`), and `config.templateVariables` bindings (`422`).
  - Writes `campaign.dispatch.requested` to `audit_logs` in the same transaction.
- **Minor Finding `F1` (LOW):** See Section 16.

---

## 7. Lease and Generation Fencing Findings

- **Claim (`campaign-dispatch.queue.ts:66-122`):** Acquires `FOR UPDATE` on `campaigns` in `runWithWorkerTenantContext`, checks `status IN ('QUEUED', 'RUNNING')`, `materialization_status = COMPLETED`, `dispatch_prepared_at IS NULL`, `dispatch_generation === jobData.dispatchGeneration`, and rejects if `status === RUNNING && dispatch_owner_id !== null && dispatch_lease_expires_at > now` (`lease_active`). Sets `status = RUNNING`, `dispatchOwnerId = ownerId`, `dispatchLeaseExpiresAt = now + leaseDurationMs` (30s).
- **Batch execution (`campaign-dispatch.queue.ts:133-312`):** Re-acquires `FOR UPDATE` on `campaigns` for the duration of the batch transaction and atomically validates `status === RUNNING && dispatch_owner_id === ownerId && dispatch_generation === jobData.dispatchGeneration && dispatch_prepared_at === null` before reading/updating recipients (`ownership_lost` if fenced).
- Because `FOR UPDATE` is held across the batch transaction, `recoverTenantCampaignDispatches` (`campaigns.repository.ts:1504-1527`) cannot steal the row mid-transaction; if a worker stalled between `claimResult` and `batchResult` and recovery incremented `dispatchGeneration`, `batchResult` immediately aborts with `ownership_lost`.
- On `hasMore && lastId` (`campaign-dispatch.queue.ts:278-293`), `dispatchOwnerId` is cleared to `null` and `dispatchLeaseExpiresAt` is refreshed to `now + leaseDurationMs`, allowing immediate continuation claim while preserving a 30s recovery window if continuation enqueue fails.

---

## 8. Recipient and Audience Integrity Findings

- Reuses immutable Phase 10.2 `campaign_recipients` rows (`PENDING` + `messageId = null`) without rebuilding or mutating `campaign_audience_exclusions` or `snapshotJson`.
- Uses deterministic keyset pagination (`id > cursorId`, `ORDER BY id ASC`, `TAKE batchSize` bounded to `10..500`). No offset pagination or unbounded loading.
- Every recipient update uses `tx.campaignRecipient.updateMany({ where: { id, tenantId, campaignId, status: PENDING, messageId: null } })`, ensuring terminal/prepared recipients are never overwritten.

---

## 9. Consent Findings

- Worker queries `contact.deletedAt`, `contact.consentStatus`, and latest `consentRecords` ordered by `CONSENT_RECORD_ORDER_BY` (`capturedAt desc, createdAt desc, id desc`) filtered by `MARKETING_CONSENT_PURPOSES` (`['whatsapp_marketing', 'all']`).
- Evaluates `resolveEffectiveMarketingConsent(rec.contact.consentStatus, rec.contact.consentRecords)` inside the batch transaction:
  - `deletedAt !== null` → `SKIPPED` (`ARCHIVED_CONTACT`)
  - `OPTED_OUT` → `SKIPPED` (`CONSENT_OPTED_OUT`)
  - `!== OPTED_IN` (`UNKNOWN` / missing) → `SKIPPED` (`CONSENT_UNKNOWN`)
  - `OPTED_IN` → `QUEUED` (`messageId = null`, `queuedAt = now`)
- **Phase 10.4.3 boundary note:** Preparation-time consent gates entry into `QUEUED`, but Phase 10.4.3 must still perform final live-send consent revalidation immediately before Meta submission.

---

## 10. BullMQ and Idempotency Findings

- BullMQ version: `"bullmq": "^5.73.2"` (checked in `apps/api/package.json` and `apps/worker/package.json`).
- Job IDs: `camp-dispatch-${campaignId}-gen-${dispatchGeneration}-${cursorId ? 'after-' + cursorId : 'start'}`.
- Retention & retry: `removeOnComplete: { count: 1000 }`, `removeOnFail: { count: 5000 }`, `attempts: 5`, exponential backoff (`delay: 2000`, worker jittered strategy capped at `60_000`ms).
- Crash scenarios:
  - _Batch commits, worker crashes before continuation enqueue:_ `dispatchOwnerId` is `null`, `dispatchLeaseExpiresAt` expires after 30s, recovery increments `dispatchGeneration` and re-enqueues from `start` — already-`QUEUED`/`SKIPPED` recipients are skipped because the query filters `status: PENDING`.
  - _Enqueue succeeds, `markDispatchEnqueued` fails:_ Recovery re-enqueues; duplicate jobs are harmless because `jobId` deduplicates in BullMQ and `claimResult` enforces `lease_active` / `already_prepared` / `stale_generation`.
- Graceful shutdown: `campaignDispatch.worker.close()` and `campaignDispatch.closeQueue()` in `apps/worker/src/worker.ts:109-111`, plus `campaignDispatchQueue?.close()` in `apps/api/src/server.ts:201`.

---

## 11. Recovery Findings

- `apps/api/src/server.ts:103-173` registers a single `60_000`ms `setInterval` (`unref()`ed) with `recoveryInFlight` guard, `NODE_ENV !== 'test'` check, and `.catch()` error handling so transient failures never stop the loop.
- `recoverTenantCampaignDispatches` (`campaigns.repository.ts:1469-1591`) bounds both queries (`take: limit`, default `20`), uses `FOR UPDATE` before incrementing `dispatchGeneration` on expired `RUNNING` leases (`dispatchLeaseExpiresAt <= now`), never steals unexpired leases, and recovers `QUEUED` campaigns with `dispatchEnqueuedAt: null` or stale unclaimed `QUEUED` rows (`updatedAt < now - 60_000`).
- **Minor Finding `F2` (LOW):** See Section 16.

---

## 12. Campaign Lifecycle Findings

- Prepared recipients have `CampaignRecipient.status = QUEUED` and `messageId = null`.
- `Campaign.status` transitions `DRAFT`/`SCHEDULED` → `QUEUED` → `RUNNING`, and remains `RUNNING` with `dispatchPreparedAt` stamped after all `PENDING` recipients are processed.
- `updateCampaign` (`campaigns.repository.ts:310-356`) locks the `campaigns` row with `FOR UPDATE` and enforces `PUBLIC_CAMPAIGN_STATUS_TRANSITIONS`; if cancelled, the worker detects `status !== RUNNING` / `status !== QUEUED, RUNNING` and exits safely.
- Phase 10.4.3 can unambiguously identify prepared recipients via `status = QUEUED AND messageId IS NULL`.

---

## 13. Tenant Isolation and Security Findings

- All API endpoints use `req.tenant!.tenantId` from `requireTenant` middleware (never body-supplied tenant IDs).
- All repository and worker DB operations run inside `db.withTenantContext` / `db.withTenantAndUserContext` (PostgreSQL `app_user` + RLS).
- Worker validates `jobData.tenantId` against `campaigns.tenant_id` in `FOR UPDATE` (`not_found` on mismatch).
- Raw SQL queries use Prisma parameterized tagged templates (`${campaignId}::uuid AND tenant_id = ${tenantId}::uuid`). No unsafe string interpolation.

---

## 14. Test Quality and Missing Coverage

- Both `phase10-4-2.integration.test.ts` (2 tests) and `phase10-4-2-worker.test.ts` (2 tests) execute against real PostgreSQL (`app_user` RLS) and real Redis/BullMQ.
- **Finding `F3` (MEDIUM):** Missing automated test scenarios:
  1. Concurrent `POST /api/v1/campaigns/:campaignId/dispatch` requests racing on `FOR UPDATE` to verify only one increments `dispatchGeneration`.
  2. Dynamic URL button parameter `422` validation and `CANCELLED`/`COMPLETED` `409` dispatch rejection.
  3. Concurrent two-worker `processCampaignDispatchJob` claims (`lease_active`) and `ownership_lost` after lease expiry.
  4. `ConsentRecord` history (`whatsapp_marketing` / `all`) overriding `Contact.consentStatus` inside `phase10-4-2-worker.test.ts`, plus invoking `registerCampaignDispatchWorker` end-to-end with `processCampaignDispatchJob` on real BullMQ.

---

## 15. Exact Verification Commands and Results

Executed independently on 2026-12-05 against the unmodified working tree:

| Command                     | Result          | Exact Counts / Output                                                                                                            |
| --------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `npm run lint`              | Passed (exit 0) | 0 errors across `apps/{api,worker,web}` and `packages/*`                                                                         |
| `npm run typecheck`         | Passed (exit 0) | All 8 workspaces passed `tsc --noEmit`                                                                                           |
| `npm run test:db`           | Passed (exit 0) | 2 files passed, 16/16 tests passed                                                                                               |
| `npm run test:api`          | Passed (exit 0) | 12 files passed, 1 skipped (`meta.live.test.ts`); 49 passed, 1 skipped (50 total); `phase10-4-2.integration.test.ts`: 2/2 passed |
| `npm run test:worker`       | Passed (exit 0) | 4 files passed, 9/9 tests passed; `phase10-4-2-worker.test.ts`: 2/2 passed                                                       |
| `npm run test:web`          | Passed (exit 0) | 9 files passed, 34/34 tests passed                                                                                               |
| `npm run format:check`      | Passed (exit 0) | `All matched files use Prettier code style!`                                                                                     |
| `npm run build`             | Passed (exit 0) | `build:packages`, `build:api`, `build:worker`, `build:web` all succeeded                                                         |
| `npm run db:migrate:status` | Passed (exit 0) | `19 migrations found`, `Database schema is up to date!`                                                                          |
| `git diff --check`          | Passed (exit 0) | No whitespace errors                                                                                                             |

Git state (`git status --short`, `git diff --cached --stat`): Zero staged changes; pre-existing unrelated modifications in `apps/api/src/config/env.ts`, `apps/worker/src/config/env.ts`, `apps/web/src/app/features/meta-setup/meta-setup.component.ts`, `apps/web/src/app/features/meta-setup/meta-setup.spec.ts`, and `docs/phase-reports/PHASE-09-IMPLEMENTATION.md` remain untouched.

---

## 16. Confirmed Defects

1. **`F1` (LOW) — Redundant enqueue on idempotent re-dispatch:**
   - **Location:** `apps/api/src/modules/campaigns/campaigns.service.ts:97-122`
   - **Behavior:** When `requestCampaignDispatch` returns `alreadyDispatched: true`, `dispatchCampaign` still calls `this.dispatcher.enqueue(...)` and `markDispatchEnqueued(...)` even if `dispatchEnqueuedAt !== null` or `dispatchPreparedAt !== null`.
   - **Impact:** Harmless (worker exits with `lease_active` or `already_prepared`), but can enqueue an unnecessary no-op BullMQ job if the original `start` job was evicted.
   - **Correction:** Skip `enqueue` / `markDispatchEnqueued` when `result.alreadyDispatched && (result.campaign.dispatchPreparedAt !== null || result.campaign.dispatchEnqueuedAt !== null)`.
2. **`F2` (LOW) — Campaign recovery nested under outbound recovery guard:**
   - **Location:** `apps/api/src/server.ts:120-141`
   - **Behavior:** `campaignsRecoveryRepo.recoverTenantCampaignDispatches` only executes inside `if (messagesRecoveryRepo && outboundMessageQueue)`.
   - **Impact:** Low in practice because both queues share `env.REDIS_URL`, but couples campaign recovery execution to outbound queue initialization.
   - **Correction:** Guard campaign recovery on `campaignsRecoveryRepo && campaignDispatchQueue` independently (while sharing the `activeTenants` query).
3. **`F3` (MEDIUM) — Automated test coverage gaps:**
   - **Location:** `apps/api/src/__tests__/phase10-4-2.integration.test.ts`, `apps/worker/src/__tests__/phase10-4-2-worker.test.ts`
   - **Behavior:** Missing tests for concurrent `POST /dispatch` calls, dynamic URL button `422` / `CANCELLED` `409`, concurrent worker `lease_active` / `ownership_lost`, `ConsentRecord` history override in Phase 10.4.2 worker tests, and real BullMQ `registerCampaignDispatchWorker` end-to-end execution.
   - **Correction:** Expand both Phase 10.4.2 test suites to cover these scenarios.

---

## 17. Recommendations

1. Short-circuit redundant BullMQ enqueues in `CampaignsService.dispatchCampaign` when `alreadyDispatched` and already enqueued/prepared (`F1`).
2. Decouple `campaignsRecoveryRepo` from `outboundMessageQueue` in `apps/api/src/server.ts` (`F2`).
3. Add the missing concurrency, consent-record override, and `registerCampaignDispatchWorker` integration tests (`F3`).
4. In Phase 10.4.3, ensure live-send workers claim `CampaignRecipient` rows where `status = QUEUED AND messageId IS NULL` and re-check live marketing consent immediately before Meta submission.

---

## 18. Complete Findings Table

| ID   | Severity | File & Lines                                                                                                     | Summary                                                                                                                                                            |
| ---- | -------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `F1` | LOW      | `apps/api/src/modules/campaigns/campaigns.service.ts:97-122`                                                     | `dispatchCampaign` re-enqueues on `alreadyDispatched: true` even when already prepared/enqueued                                                                    |
| `F2` | LOW      | `apps/api/src/server.ts:120-141`                                                                                 | `campaignsRecoveryRepo` nested inside `if (messagesRecoveryRepo && outboundMessageQueue)`                                                                          |
| `F3` | MEDIUM   | `apps/api/src/__tests__/phase10-4-2.integration.test.ts`, `apps/worker/src/__tests__/phase10-4-2-worker.test.ts` | Missing test coverage for concurrent dispatch/claim races, dynamic URL button `422`, `ConsentRecord` override, and real `registerCampaignDispatchWorker` execution |

---

## 19. Deviations from Approved Phase 10.4.1 Architecture

- None of architectural consequence. All Phase 10.4.2 schema columns, indexes, queue names, generation-fenced leases, keyset batching, non-sending `QUEUED` (`messageId = NULL`) semantics, and recovery sweeps conform to `docs/phase-reports/PHASE-10.4.1-ARCHITECTURE.md`.
