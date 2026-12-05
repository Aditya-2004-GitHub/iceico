# Phase 10.4.2: Durable Campaign Dispatch Engine (Non-Sending) Implementation Report

## 1. Overview

Phase 10.4.2 implements the durable, tenant-safe, **strictly non-sending** campaign dispatch preparation engine in accordance with `docs/phase-reports/PHASE-10.4.1-ARCHITECTURE.md`.

**Strict Non-Sending Guarantee:**

- Zero `Message` records are created during Phase 10.4.2.
- Zero `outbound-messages` BullMQ jobs are enqueued.
- Zero calls are made to Meta Graph APIs (`MetaGraphClient`, `WorkerMetaSender`, or WABA credential decryption).
- Phase 8 `recoverTenantOutboundDispatches` continues to operate exclusively on `Message` rows and never touches `CampaignRecipient` rows.
- When all `PENDING` recipients have been prepared into `QUEUED` (`messageId = NULL`) or `SKIPPED`, `Campaign.dispatchPreparedAt` is stamped and `Campaign.status` remains `RUNNING` (never prematurely marked `COMPLETED`) until Phase 10.4.3 implements live message delivery.

---

## 2. Database Schema & Migration

- **Schema (`prisma/schema.prisma`)**:
  - `Campaign` additions:
    - `pausedAt DateTime?`
    - `dispatchOwnerId String?`
    - `dispatchGeneration Int @default(0)`
    - `dispatchLeaseExpiresAt DateTime?`
    - `dispatchEnqueuedAt DateTime?`
    - `dispatchPreparedAt DateTime?`
    - `dispatchError String?`
    - `@@index([status, dispatchLeaseExpiresAt])`
  - `CampaignRecipient` additions:
    - `@@unique([tenantId, messageId])`
    - `@@index([tenantId, campaignId, status, id])`
- **Migration**:
  - `prisma/migrations/20261205120000_phase10_4_2_campaign_dispatch/migration.sql` (forward-only, deployed cleanly with `npm run db:migrate:deploy`).

---

## 3. Shared Configuration & Contracts

- `packages/shared-config/src/index.ts`:
  - Added `CAMPAIGN_DISPATCH: 'campaign-dispatch'` to `QUEUE_NAMES`.
- `packages/shared-types/src/index.ts`:
  - Extended `CampaignDto` with optional `dispatchGeneration`, `dispatchPreparedAt`, and `dispatchError`.
  - Added `CampaignDispatchJobPayload` and `CampaignDispatchResultDto`.

---

## 4. API Dispatch Endpoint, Validation & Recovery

- **Endpoint**: `POST /api/v1/campaigns/:campaignId/dispatch`
  - Protected by authentication, tenant context, `campaigns:write` RBAC permission, `requireCsrf`, and Zod schema validation (`dispatchCampaignSchema` in `apps/api/src/modules/campaigns/campaigns.schema.ts`).
  - Returns `202 Accepted` with `{ campaign, enqueued, jobId }`.
- **Precondition Validation (`apps/api/src/modules/campaigns/campaigns.repository.ts`)**:
  - Row-level lock (`SELECT id FROM campaigns ... FOR UPDATE`) inside `db.withTenantAndUserContext`.
  - Cross-tenant or missing campaign returns `404 NotFoundError`.
  - Idempotent return when campaign is already `QUEUED` or `RUNNING`.
  - Rejects non-`DRAFT`/`SCHEDULED` status or unmaterialized (`materializationStatus !== COMPLETED`) campaigns with `409 ConflictError`.
  - Rejects missing template, non-`APPROVED` template, non-`TEXT` header formats, dynamic URL button parameters, or missing `config.templateVariables` mappings with `422 UNPROCESSABLE_ENTITY`.
- **Durable Enqueue & Recovery (`campaigns.service.ts`, `campaigns.dispatcher.ts`, `server.ts`)**:
  - Transitions campaign to `QUEUED`, increments `dispatchGeneration`, resets lease/prepared/error fields, and writes an `AuditLog` entry before attempting BullMQ enqueue.
  - BullMQ dispatcher (`createBullMqCampaignDispatchDispatcher`) builds deterministic job IDs (`camp-dispatch-${campaignId}-gen-${dispatchGeneration}-${cursorId ? 'after-' + cursorId : 'start'}`) with `removeOnComplete: { count: 1000 }`, `removeOnFail: { count: 5000 }`, and `attempts: 5`.
  - If Redis enqueue fails, the DB commit remains durable (`dispatchEnqueuedAt = null`) and `recoverTenantCampaignDispatches` (60s recovery sweep in `apps/api/src/server.ts`) picks up un-enqueued `QUEUED` campaigns and expired `RUNNING` dispatch leases.

---

## 5. Worker Dispatch Preparation Processor

- **Processor (`apps/worker/src/queues/campaign-dispatch.queue.ts`)**:
  - Registered in `apps/worker/src/worker.ts` alongside graceful shutdown (`worker.close()` and `closeQueue()`).
  - Acquires a 30-second lease (`dispatchOwnerId`, `dispatchLeaseExpiresAt`) fenced by `dispatchGeneration` and `status IN ('QUEUED', 'RUNNING')`.
  - Transitions `QUEUED` -> `RUNNING` on lease acquisition.
  - Processes `PENDING` `CampaignRecipient` rows in bounded keyset batches (`id > cursorId`, `ORDER BY id ASC`, `TAKE batchSize`).
  - Re-evaluates live marketing consent (`whatsapp_marketing` / `all` `ConsentRecord` history + `Contact.consentStatus` fallback via `@whatsapp-saas/shared-utils`) and contact archive status (`archivedAt`):
    - Opted-out, unknown, or archived contacts transition to `SKIPPED`.
    - Eligible opted-in contacts transition to `QUEUED` with `messageId = NULL` and `queuedAt = NOW()`.
  - If more `PENDING` recipients remain after the batch, updates `dispatchLeaseExpiresAt` and enqueues a continuation job (`after-${lastId}`) on `campaign-dispatch`.
  - When no `PENDING` recipients remain, sets `dispatchPreparedAt = NOW()` and clears `dispatchOwnerId` and `dispatchLeaseExpiresAt` while keeping `Campaign.status = RUNNING`.

---

## 6. Testing & Verification

- **API Integration Tests (`apps/api/src/__tests__/phase10-4-2.integration.test.ts`)**:
  - Precondition checks (`409` unmaterialized, `422` missing template variable, `422` unapproved template, `422` media header template).
  - Cross-tenant `404` isolation.
  - Redis outage resilience (`202` with `enqueued: false`, `dispatchEnqueuedAt: null`) and `recoverTenantCampaignDispatches` recovery.
  - Expired `RUNNING` dispatch lease recovery vs. active unexpired lease preservation.
  - Phase 8 `recoverTenantOutboundDispatches` isolation (`0` `Message` rows created).
- **Worker Integration Tests (`apps/worker/src/__tests__/phase10-4-2-worker.test.ts`)**:
  - Multi-batch keyset preparation (15 contacts, `batchSize: 10`), live consent / archived `SKIPPED` handling, stale `dispatchGeneration` fencing, cross-tenant `not_found`, mid-batch rollback & retry, `Campaign.status === RUNNING` + `dispatchPreparedAt != null` with `0` `Message` rows, and real BullMQ queue + worker continuation with `removeOnComplete: { count: 1000 }`.

---

## 7. Independent Audit Remediation (F1, F2, F3)

Following `docs/phase-reports/PHASE-10.4.2-INDEPENDENT-AUDIT.md`:

- **F1 (Redundant Idempotent Enqueue):**
  - `CampaignsRepository.requestCampaignDispatch` now returns `dispatchEnqueuedAt` and `dispatchPreparedAt`.
  - `CampaignsService.dispatchCampaign` short-circuits without calling `dispatcher.enqueue` or `markDispatchEnqueued` when `alreadyDispatched` is `true` and either `dispatchPreparedAt !== null` or `dispatchEnqueuedAt !== null`, while preserving recovery enqueueing when `dispatchEnqueuedAt === null` and `dispatchPreparedAt === null`.
- **F2 (Decoupled Campaign Recovery Sweep):**
  - Extracted `runTenantRecoverySweep` into `apps/api/src/recovery.ts` and updated `apps/api/src/server.ts` so `campaigns` recovery (`campaignsRecoveryRepo && campaignDispatchQueue`) runs independently of `outbound` recovery (`messagesRecoveryRepo && outboundMessageQueue`) within the single 60-second `recoveryInFlight`-guarded interval.
- **F3 (Expanded Integration Test Coverage):**
  - `apps/api/src/__tests__/phase10-4-2.integration.test.ts`: Added tests for F1 short-circuit vs. un-enqueued recovery, F2 independent `runTenantRecoverySweep` with `outbound: null`, F3-A concurrent `POST /dispatch` requests (`FOR UPDATE` serialization, single generation increment), and F3-B dynamic URL button `422` and `CANCELLED`/`COMPLETED` `409` validations.
  - `apps/worker/src/__tests__/phase10-4-2-worker.test.ts`: Added tests for F3-C concurrent worker claims + `lease_active` + `stale_generation`, F3-D canonical `ConsentRecord` history (`whatsapp_marketing`, `all`, historical opt-out override, `UNKNOWN`, archived contacts), and F3-E real `registerCampaignDispatchWorker` end-to-end multi-batch execution on `campaign-dispatch` with zero `Message` rows and zero `outbound-messages` jobs.
