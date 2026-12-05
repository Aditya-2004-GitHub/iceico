# Phase 10.4.1: Campaign Dispatch Architecture & Database Design

**Date:** 2026-12-05
**Status:** Architecture Investigation Only (No Implementation)
**Prerequisite:** Phase 10.1, Phase 10.2, Phase 10.3 (all verified in repository)

---

## 1. Executive Summary

Phase 10.4 introduces durable, consent-safe, rate-controlled bulk WhatsApp campaign dispatch on top of the existing Phase 8 messaging engine, Phase 10.1 campaign APIs, and Phase 10.2 immutable audience snapshots.

**Core Architectural Principle:**
Do **not** build a second independent WhatsApp sending engine. The existing Phase 8 `outbound-messages` BullMQ worker (`apps/worker/src/queues/outbound-message.queue.ts`), `MetaGraphClient` / `createWorkerMetaSender`, AES-256-GCM WABA credential decryption, pre-send live consent recheck, `AMBIGUOUS_TIMEOUT` -> `UNKNOWN` protection, `OutboxEvent` realtime publisher, and `meta-webhook-events` status progression already solve the hardest distributed-messaging problems.

Phase 10.4 should add a **Campaign Orchestrator** (`campaign-dispatch` queue + scheduler) that:

1. Claims eligible `QUEUED` / due `SCHEDULED` campaigns using a lease-protected `FOR UPDATE` row lock.
2. Iterates `PENDING` `CampaignRecipient` rows in bounded keyset batches (`id > cursorId`), checks live campaign state (`RUNNING` vs `PAUSED` / `CANCELLED`), revalidates live consent, resolves template parameters from immutable `snapshotJson`, atomically creates `Message` (with deterministic `idempotencyKey = campaign:{campaignId}:recipient:{recipientId}`) + `Conversation` + `CampaignRecipient.status = QUEUED` + `messageId`, and enqueues onto the existing `outbound-messages` queue.
3. Synchronizes `Message` lifecycle outcomes (`PROCESSING`, `SENT`, `DELIVERED`, `READ`, `FAILED`, `CANCELLED`, `UNKNOWN`) back to `CampaignRecipient` across worker send, webhook status updates, and periodic recovery—computing campaign completion (`COMPLETED` / `FAILED`) from committed database counts.

---

## 2. Verified Existing Architecture

> Every item below was directly verified in source files.

- **Database & RLS (`prisma/schema.prisma`, `packages/database/src/index.ts`)**:
  - `app_user` role with `ENABLE` + `FORCE ROW LEVEL SECURITY` on tenant-owned tables (`campaigns`, `campaign_recipients`, `campaign_audience_exclusions`, `messages`, `message_events`, `outbox_events`, `conversations`, `contacts`, `consent_records`, `message_templates`, `whatsapp_business_accounts`, `phone_numbers`).
  - Composite `(tenant_id, id)` foreign keys across `Campaign`, `CampaignRecipient`, `Message`, `MessageEvent`, `Contact`, `MessageTemplate`, `WhatsappBusinessAccount`, `PhoneNumber`.
  - DB triggers on `campaign_recipients` (`trg_prevent_campaign_recipient_snapshot_mutation`) allow updating `status`, `message_id`, `error_code`, `failure_message`, `queued_at`, `sent_at`, `delivered_at`, `read_at`, `failed_at`, while blocking mutations to `snapshot_json`, `snapshot_version`, `contact_id`, `campaign_id`, `tenant_id`.
- **Campaigns (`apps/api/src/modules/campaigns/campaigns.repository.ts`, `campaigns.routes.ts`, `campaigns.schema.ts`)**:
  - `INTERNAL_CAMPAIGN_STATUS_TRANSITIONS` already defines `DRAFT`, `SCHEDULED`, `QUEUED`, `RUNNING`, `PAUSED`, `COMPLETED`, `CANCELLED`, `FAILED`.
  - Public `PATCH /api/v1/campaigns/:campaignId` restricts clients to `DRAFT | SCHEDULED | CANCELLED`.
  - `GET /api/v1/campaigns/:campaignId/stats` computes counts dynamically via `GROUP BY status` on `campaign_recipients`.
  - `materializeAudience` uses atomic lease ownership (`materializationOwnerId`, `materializationLeaseExpiresAt`, `materializationError`).
- **Outbound Messaging (`apps/api/src/modules/messages/messages.repository.ts`, `messages.service.ts`, `messages.dispatcher.ts`)**:
  - BullMQ queue `outbound-messages` (`QUEUE_NAMES.OUTBOUND_MESSAGES`), job name `send-whatsapp-message`, deterministic `jobId: out-msg-{messageId}`, 5 attempts, exponential backoff (2s base, 60s cap + jitter).
  - `recoverTenantOutboundDispatches` runs every 60s in `apps/api/src/server.ts` for active tenants: reconciles stale `PROCESSING` messages (`metaMessageId != null` -> `SENT`; `metaMessageId == null` -> `UNKNOWN`) and re-enqueues undispatched `QUEUED` messages.
- **Worker (`apps/worker/src/worker.ts`, `outbound-message.queue.ts`, `meta-webhook.queue.ts`, `meta-sender.ts`)**:
  - Connects as `app_user` (`db.verifyRole('app_user')`), runs `bootstrap-health`, `meta-webhook-events`, and `outbound-messages` workers with configurable `WORKER_CONCURRENCY` and graceful shutdown.
  - `processOutboundMessageJob` claims `QUEUED -> PROCESSING` (`attemptCount + 1`), rechecks live consent (`resolveEffectiveMarketingConsent` / `CONSENT_RECORD_ORDER_BY`), enforces Redis Lua per-tenant rate limit (`rl:outbound:msg:${tenantId}:${bucket}`), decrypts `waba.credentialRef` via `decryptWorkerMetaCredential`, calls `sender.sendTemplateMessage`, and classifies errors (`PERMANENT`, `TRANSIENT`, `RATE_LIMITED`, `AMBIGUOUS_TIMEOUT`, `AMBIGUOUS_NETWORK`).
  - `applyMessageStatusWebhook` looks up `Message` by `(metaMessageId, tenantId)`, deduplicates via `MessageEvent (tenant_id, provider_event_id)`, and advances `Message.status` monotonically (`SENT -> DELIVERED -> READ` or `FAILED`).
- **Frontend (`apps/web/src/app/features/campaigns/`)**:
  - Phase 10.3 UI exposes `DRAFT -> SCHEDULED`, `DRAFT/SCHEDULED -> CANCELLED`, `DELETE` (unmaterialized `DRAFT`), audience preview/materialization, immutable `snapshot` display, and neutral Phase 10.4 notice.

---

## 3. Reusable Component Inventory

| Component                    | Exact File Path                                                                          | Existing Responsibility                                                                                     | Reuse Strategy                                  | Changes Required                                                                                                                                  | Risks                                                                                                                          |
| ---------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **Outbound Worker**          | `apps/worker/src/queues/outbound-message.queue.ts`                                       | Claims `Message`, rechecks consent, rate-limits, calls Meta, handles `UNKNOWN`/retries, emits `OutboxEvent` | **Reuse directly** for every campaign `Message` | Sync `Message` outcome (`PROCESSING`, `SENT`, `FAILED`, `CANCELLED`, `UNKNOWN`) to `CampaignRecipient`; add optional WABA/campaign rate-limit key | High-volume campaigns sharing queue with interactive Inbox replies could starve Inbox unless priority/rate-budget is separated |
| **Meta Sender & Decryptor**  | `apps/worker/src/meta/meta-sender.ts`                                                    | AES-256-GCM decryption, `MetaGraphClient` send, `WorkerMetaSendError` classification                        | **Reuse directly**                              | None for basic template send; verify media/header parameter forwarding                                                                            | Must keep `AMBIGUOUS_TIMEOUT`/`AMBIGUOUS_NETWORK` unrecoverable                                                                |
| **Meta Graph Client**        | `apps/api/src/modules/meta/meta.client.ts`                                               | `sendTemplateMessage` (`POST /{phoneNumberId}/messages`), `listMessageTemplates`                            | **Reuse directly**                              | None                                                                                                                                              | Timeout (10s default) must remain non-retried on `AMBIGUOUS_TIMEOUT`                                                           |
| **Outbound Dispatcher**      | `apps/api/src/modules/messages/messages.dispatcher.ts`                                   | BullMQ `outbound-messages` producer (`jobId: out-msg-{messageId}`)                                          | **Reuse directly**                              | Add optional BullMQ `priority` option (e.g. interactive = 1, campaign = 10)                                                                       | Redis unavailability leaves `Message` in `QUEUED` (`dispatchedAt: null`) — handled by recovery loop                            |
| **Message Recovery**         | `apps/api/src/modules/messages/messages.repository.ts`                                   | `recoverTenantOutboundDispatches` (60s sweep in `server.ts`)                                                | **Reuse & extend**                              | Sync recovered `SENT`/`UNKNOWN` back to `CampaignRecipient`                                                                                       | `take: 50` per tenant per 60s may lag for large failed-Redis campaign bursts; increase batch or add campaign sweep             |
| **Webhook Status Processor** | `apps/worker/src/queues/meta-webhook.queue.ts`                                           | `applyMessageStatusWebhook` (`sent`/`delivered`/`read`/`failed` -> `Message` + `OutboxEvent`)               | **Reuse & extend**                              | Update linked `CampaignRecipient` status + `sentAt`/`deliveredAt`/`readAt`/`failedAt`                                                             | Out-of-order webhooks must preserve monotonic progression on `CampaignRecipient`                                               |
| **Consent Helpers**          | `packages/shared-utils/src/index.ts`                                                     | `resolveEffectiveMarketingConsent`, `MARKETING_CONSENT_PURPOSES`, `CONSENT_RECORD_ORDER_BY`                 | **Reuse directly**                              | None                                                                                                                                              | None                                                                                                                           |
| **Outbox & Realtime**        | `apps/worker/src/realtime/outbox-publisher.ts`, `apps/api/src/realtime/socket.server.ts` | Durable `OutboxEvent` -> Redis pub/sub -> Socket.IO                                                         | **Reuse & extend**                              | Add `campaign.progress.updated` / `campaign.status.updated` to `RealtimeEventName`                                                                | High-frequency per-recipient Socket.IO events could flood UI; throttle/batch campaign progress events                          |
| **Campaign Repo**            | `apps/api/src/modules/campaigns/campaigns.repository.ts`                                 | CRUD, stats `GROUP BY`, `INTERNAL_CAMPAIGN_STATUS_TRANSITIONS`                                              | **Reuse & extend**                              | Add internal dispatch/pause/resume/cancel/recovery repository methods                                                                             | Preserve `PUBLIC_CAMPAIGN_STATUS_TRANSITIONS` restriction on `PATCH`                                                           |

---

## 4. Current Campaign Lifecycle vs. Proposed Dispatch Lifecycle

### Verified Existing Statuses (`prisma/schema.prisma`)

- `CampaignStatus`: `DRAFT`, `SCHEDULED`, `QUEUED`, `RUNNING`, `PAUSED`, `COMPLETED`, `CANCELLED`, `CANCELED` (deprecated), `FAILED`.
- `CampaignRecipientStatus`: `PENDING`, `QUEUED`, `PROCESSING`, `SENT`, `DELIVERED`, `READ`, `FAILED`, `SKIPPED`, `UNKNOWN`, `CANCELLED`.
- `CampaignMaterializationStatus`: `NOT_STARTED`, `IN_PROGRESS`, `COMPLETED`, `FAILED`.

### Proposed Dispatch State Machine

```mermaid
stateDiagram-v2
    [*] --> DRAFT
    DRAFT --> SCHEDULED : Public PATCH (APPROVED template + future scheduledAt)
    DRAFT --> QUEUED : Public POST /dispatch (requires COMPLETED materialization + APPROVED template)
    SCHEDULED --> QUEUED : Scheduler due (scheduledAt <= now)
    DRAFT --> CANCELLED : Public PATCH / Cancel
    SCHEDULED --> CANCELLED : Public PATCH / Cancel
    QUEUED --> RUNNING : Campaign worker claims dispatch lease
    QUEUED --> CANCELLED : Public Cancel before claim
    RUNNING --> PAUSED : Public POST /pause
    PAUSED --> RUNNING : Public POST /resume (re-enqueues orchestrator)
    PAUSED --> CANCELLED : Public POST /cancel
    RUNNING --> CANCELLED : Public POST /cancel (stops remaining PENDING)
    RUNNING --> COMPLETED : All recipients terminal (0 PENDING/QUEUED/PROCESSING)
    RUNNING --> FAILED : Unrecoverable campaign-level failure (e.g. missing template/WABA)
```

### Record Relationship & Creation/Update Timeline

1. **Campaign accepted for dispatch** (`POST /api/v1/campaigns/:id/dispatch` or scheduler poll):
   - `Campaign` transitions `DRAFT | SCHEDULED -> QUEUED` (requires `materializationStatus === 'COMPLETED'` and `template.status === 'APPROVED'`).
   - Enqueues 1 BullMQ job on `campaign-dispatch` (`jobId: camp-dispatch-{campaignId}`).
2. **Campaign claimed by orchestrator worker**:
   - `Campaign` acquires lease (`QUEUED -> RUNNING`, `dispatchOwnerId`, `dispatchLeaseExpiresAt`, `startedAt`).
3. **Recipient batch claimed & Message persisted**:
   - Orchestrator selects `PENDING` `CampaignRecipient` rows (`id > cursorId`, `take: batchSize`), verifies `Campaign.status === RUNNING` & `dispatchOwnerId`, rechecks live consent (`resolveEffectiveMarketingConsent` + `deletedAt === null`).
   - If consent revoked/archived -> `CampaignRecipient` updates to `SKIPPED` (`CONSENT_REVOKED` / `ARCHIVED_CONTACT`), no `Message` created.
   - If eligible -> upserts `Conversation`, creates `Message` (`status: QUEUED`, `idempotencyKey: campaign:${campaignId}:recipient:${recipientId}`), updates `CampaignRecipient` (`status: QUEUED`, `messageId`, `queuedAt`), and after commit enqueues `outbound-messages` (`jobId: out-msg-${messageId}`, lower priority than interactive Inbox).
4. **Outbound worker submits to Meta**:
   - `processOutboundMessageJob` claims `Message` (`QUEUED -> PROCESSING`), rechecks live consent (`CANCELLED` if revoked), calls `MetaGraphClient.sendTemplateMessage`, and persists:
     - Meta 200 + `wamid`: `Message` -> `SENT` (`metaMessageId`, `sentAt`), `MessageEvent`, `CampaignRecipient` -> `SENT` (`sentAt`).
     - `AMBIGUOUS_TIMEOUT` / `AMBIGUOUS_NETWORK` / persist crash: `Message` -> `UNKNOWN`, `CampaignRecipient` -> `UNKNOWN` (never retried).
     - `PERMANENT` error: `Message` -> `FAILED`, `CampaignRecipient` -> `FAILED` (`errorCode`, `failureMessage`, `failedAt`).
     - `TRANSIENT` / `RATE_LIMITED`: `Message` -> `QUEUED` for BullMQ retry.
5. **Webhook delivery & read updates**:
   - `applyMessageStatusWebhook` advances `Message` (`SENT -> DELIVERED -> READ` or `FAILED`) and updates linked `CampaignRecipient` monotonically.

### Answers to the 15 Architecture Questions

1. **Eligible for dispatch**: `Campaign.materializationStatus === 'COMPLETED'`, `template.status === 'APPROVED'`, connected `WABA` & `PhoneNumber`, and either user triggers `POST /dispatch` (`DRAFT -> QUEUED`) or scheduler sees `SCHEDULED` with `scheduledAt <= NOW()`.
2. **Worker campaign claim**: `FOR UPDATE` row lock on `campaigns(id, tenant_id)` checks `status IN ('QUEUED', 'RUNNING')` and (`dispatchOwnerId IS NULL` or `dispatchLeaseExpiresAt <= NOW()`), sets `status = 'RUNNING'`, `dispatchOwnerId = workerRunId`, `dispatchLeaseExpiresAt = NOW() + 30s`, `startedAt = COALESCE(startedAt, NOW())`.
3. **Campaign ownership**: Stored via `campaigns.dispatch_owner_id` (UUID) + `campaigns.dispatch_lease_expires_at` (`TIMESTAMPTZ`).
4. **Recipient batch selection**: Keyset pagination (`status = 'PENDING'`, `id > cursorId`, `orderBy: { id: 'asc' }`, `take: batchSize`) inside per-batch `withTenantContext` transactions.
5. **Duplicate campaign jobs prevented**: Deterministic BullMQ `jobId` (`camp-dispatch-{campaignId}` for initial run; `camp-dispatch-{campaignId}-resume-{epoch}` on resume/recovery) + DB `dispatchOwnerId` lease check.
6. **Recipient-level idempotency**: `Message.idempotencyKey = campaign:${campaignId}:recipient:${recipientId}` backed by existing `@@unique([tenantId, idempotencyKey])` on `messages`, plus conditional `CampaignRecipient.updateMany({ where: { id, status: 'PENDING', messageId: null } })`.
7. **Concurrent worker prevention**: Orchestrator batch transaction checks `dispatchOwnerId === ownerId`; outbound worker claims `Message` atomically via `updateMany({ where: { id, tenantId, status: 'QUEUED' }, data: { status: 'PROCESSING' } })`.
8. **Stale processing leases recovered**:
   - Campaign orchestrator lease: expired `dispatchLeaseExpiresAt <= NOW()` allows another worker to steal ownership and resume remaining `PENDING` recipients.
   - Individual `Message` processing lease: existing 60s `recoverTenantOutboundDispatches` reconciles stale `PROCESSING` (`> 5m`) to `SENT` (if `metaMessageId` set) or `UNKNOWN` (if null) and syncs `CampaignRecipient`.
9. **Progress calculation**: Derived dynamically via `GROUP BY status` on `campaign_recipients` (already implemented in `CampaignsRepository.getCampaignStats`), avoiding denormalized counter drift.
10. **Partial failures**: Individual recipient failures set `CampaignRecipient.status = 'FAILED'` (or `'SKIPPED'` / `'UNKNOWN'`) without aborting the campaign; campaign transitions to `COMPLETED` once `PENDING + QUEUED + PROCESSING == 0` (even if some recipients failed/skipped), or `FAILED` if a campaign-wide precondition fails (e.g., WABA disconnected/missing).
11. **Worker restarts**: Graceful shutdown (`worker.close()`) finishes active batch/HTTP calls; any interrupted `PENDING` recipients are resumed on expired `dispatchLeaseExpiresAt`, and any in-flight `Message` is recovered by `recoverTenantOutboundDispatches`.
12. **Redis unavailable**:
    - If Redis fails during `POST /dispatch` or `PAUSED -> RUNNING`, `Campaign` remains `QUEUED` / `RUNNING` in PostgreSQL; a 60s API/worker recovery sweep re-enqueues `QUEUED` or expired-lease `RUNNING` campaigns.
    - If Redis fails after `Message` creation before `outbound-messages` enqueue, `Message.dispatchedAt` remains `null` and `recoverTenantOutboundDispatches` enqueues it when Redis returns.
    - If Redis fails during worker rate-limiting, `outbound-message.queue.ts` already fails closed (`rateAllowed = false`, resets `Message` to `QUEUED` and delays).
13. **PostgreSQL temporarily unavailable**: BullMQ retries orchestrator/outbound jobs with backoff; `Message` claim happens in DB before Meta HTTP call, so no Meta send occurs while DB is unreachable.
14. **Retry coordination**: Campaign orchestrator never retries Meta sends itself; `outbound-messages` handles per-message BullMQ exponential backoff (`attempts: 5`), resetting `Message` & `CampaignRecipient` cleanly, while `AMBIGUOUS_TIMEOUT` / `PERMANENT` throw `UnrecoverableError`.
15. **Cancellation during batch processing**: Every orchestrator batch transaction locks `campaigns` `FOR UPDATE` and aborts immediately if `status !== 'RUNNING'` (e.g., `PAUSED` or `CANCELLED`). On `CANCELLED`, remaining `PENDING` `CampaignRecipient`s are bulk-updated to `CANCELLED`, and `processOutboundMessageJob` checks linked `Campaign.status === 'CANCELLED'` before Meta send (cancelling `QUEUED` messages).

---

## 5. Meta WhatsApp Outbound Design

- **Reused client**: `createWorkerMetaSender` -> `MetaGraphClient.sendTemplateMessage` (`POST https://graph.facebook.com/{graphApiVersion}/{phoneNumberId}/messages`, default 10s `AbortSignal.timeout`).
- **Template & Parameter Substitution**:
  - `Campaign.configJson.templateVariables` (already captured by Phase 10.3 UI) maps `{{1}}`, `{{2}}`, ... placeholders to either static values or `CampaignRecipient.snapshotJson` paths (`snapshot.displayName`, `snapshot.phoneE164`, `snapshot.attributes.<key>`).
  - **Important**: Parameter substitution MUST read exclusively from `CampaignRecipient.snapshotJson` (never live `Contact` fields) so historical recipient personalization matches the materialized snapshot.
  - Build Meta `components` array (`[{ type: 'header' | 'body', parameters: [{ type: 'text', text: resolvedValue }] }]`) and store in `Message.payloadJson.components`.
  - Media headers (`IMAGE` / `VIDEO` / `DOCUMENT`) and dynamic URL buttons are currently not configurable in Phase 10.3 UI; Phase 10.4.3 must validate that templates requiring media headers either have media metadata in `configJson` or are rejected before dispatch.
- **WABA & Phone Selection**:
  - Validate `MessageTemplate.status === 'APPROVED'` at dispatch start; resolve `WABA` (`template.wabaId`, `status === 'CONNECTED'`) and default `CONNECTED` `PhoneNumber` for that WABA (or optional `configJson.phoneNumberId` validated against `tenantId` + `wabaId`).
  - Decrypt `waba.credentialRef` via `decryptWorkerMetaCredential` inside the worker only (never logged or returned to API).
- **Throughput & Rate Limiting**:
  - Add per-WABA Redis rate limiter alongside existing per-tenant limiter, plus BullMQ priority (`outbound-messages` priority `1` for Inbox/API direct sends vs `10` for campaign sends) so bulk campaigns do not starve interactive customer replies.
- **Ambiguous Outcome Rule**:
  - `TimeoutError` / `AbortError` (`AMBIGUOUS_TIMEOUT`), post-connect socket reset (`AMBIGUOUS_NETWORK`), or DB failure after Meta HTTP 200 (`META_ACCEPT_PERSIST_FAILED`) MUST transition both `Message` and `CampaignRecipient` to `UNKNOWN` and throw `UnrecoverableError`. **Never blindly retry an ambiguous send.**

---

## 6. Consent and Compliance

- **Snapshot is NOT authorization**: `snapshotJson.consentStatusAtSnapshot` is historical audit metadata only.
- **Final pre-send consent checks** (reusing `@whatsapp-saas/shared-utils` `resolveEffectiveMarketingConsent`, `MARKETING_CONSENT_PURPOSES`, `CONSENT_RECORD_ORDER_BY`):
  1. **At orchestrator batch creation** (before creating `Message`): Re-evaluate live `Contact.deletedAt === null` and `resolveEffectiveMarketingConsent(contact.consentStatus, latestMarketingRecord)`. If not `OPTED_IN`, mark `CampaignRecipient.status = 'SKIPPED'` (`errorCode: 'CONSENT_REVOKED'` or `'ARCHIVED_CONTACT'`).
  2. **Immediately before Meta HTTP POST** (inside `processOutboundMessageJob` in `outbound-message.queue.ts`): Existing Phase 8 check re-queries live `Contact.deletedAt` and `ConsentRecord` (`whatsapp_marketing` / `all`) after claiming `PROCESSING`. If revoked while queued in BullMQ, `Message` -> `CANCELLED` (`CONSENT_REVOKED`) and synced `CampaignRecipient` -> `CANCELLED`.
- **Race mitigation**: Minimizing queue lag via bounded orchestrator batching + BullMQ priority + post-claim DB recheck narrows the consent-check-to-send window to milliseconds (only the single PostgreSQL query -> Meta HTTP POST gap remains, which is irreducible without distributed locks on external Meta APIs).

---

## 7. Database and Migration Design

### Proposed Minimal Schema Changes (Forward-Only Migration)

All existing data is preserved; all new columns are nullable or have safe defaults.

1. **`Campaign` (`campaigns`)**:
   - `dispatchOwnerId String? @map("dispatch_owner_id") @db.Uuid` (nullable, default `null`) — active orchestrator lease owner.
   - `dispatchLeaseExpiresAt DateTime? @map("dispatch_lease_expires_at") @db.Timestamptz(6)` (nullable, default `null`) — lease expiry for crash recovery.
   - `pausedAt DateTime? @map("paused_at") @db.Timestamptz(6)` (nullable, default `null`) — timestamp when paused.
   - `dispatchError String? @map("dispatch_error") @db.VarChar(500)` (nullable, default `null`) — observable campaign-level failure reason.
   - Index: `@@index([status, scheduledAt])` (or `[tenantId, status, scheduledAt]` already exists; add `[status, dispatchLeaseExpiresAt]` for recovery sweep).

2. **`CampaignRecipient` (`campaign_recipients`)**:
   - **No new columns strictly required for MVP** because `status`, `messageId`, `errorCode`, `failureMessage`, `queuedAt`, `sentAt`, `deliveredAt`, `readAt`, `failedAt` **already exist** in `prisma/schema.prisma`, and `Message` already carries `attemptCount`, `processingStartedAt`, `metaMessageId`, and `idempotencyKey`!
   - Optional index: `@@index([tenantId, messageId])` on `campaign_recipients` so webhook & worker `Message -> CampaignRecipient` reverse lookups execute in O(1) index scan!
   - Check trigger compatibility: `trg_prevent_campaign_recipient_snapshot_mutation` already permits updating `status`, `message_id`, `error_code`, `failure_message`, `queued_at`, `sent_at`, `delivered_at`, `read_at`, `failed_at`.

3. **`Message` (`messages`)**:
   - **No new columns required** (`idempotencyKey`, `purpose`, `templateId`, `payloadJson`, `status`, `metaMessageId`, `attemptCount`, `processingStartedAt` already exist).

---

## 8. BullMQ Design

- **New Queue**: `QUEUE_NAMES.CAMPAIGN_DISPATCH = 'campaign-dispatch'` (`packages/shared-config/src/index.ts`).
  - Job `dispatch-campaign`: `{ campaignId, tenantId, trigger: 'manual' | 'scheduled' | 'resume' | 'recovery' }`, `jobId: camp-dispatch-${campaignId}` (or with resume/recovery suffix), `attempts: 5`, exponential backoff.
  - Processes one bounded batch (e.g. `100` `PENDING` recipients) per job/loop iteration, re-enqueuing continuation or looping while checking `RUNNING` status and extending `dispatchLeaseExpiresAt`.
- **Existing Queue Reused**: `QUEUE_NAMES.OUTBOUND_MESSAGES = 'outbound-messages'`
  - Add BullMQ `priority`: `1` for direct API / Shared Inbox messages, `10` for campaign messages.
  - Worker concurrency & Redis Lua rate limiter enforce per-tenant and per-WABA caps.

---

## 9. Tenant Isolation and Security

- **PostgreSQL RLS & Composite FKs**: All worker and API queries execute inside `withTenantContext` / `withTenantAndUserContext` (`app_user`, `app.current_tenant_id`). Composite FKs prevent cross-tenant `Campaign -> Template`, `CampaignRecipient -> Message`, and `Message -> Contact`.
- **Trusted Worker Context**: Campaign orchestrator and outbound worker derive `tenantId`, `wabaId`, `phoneNumberId`, `templateId`, and `contactId` strictly from validated DB rows, never blindly trusting job payload fields beyond `(tenantId, campaignId)` lookup keys.
- **RBAC & CSRF**: Public lifecycle endpoints (`POST /dispatch`, `POST /pause`, `POST /resume`, `POST /cancel`) require `campaigns:write` + `requireCsrf`.
- **Secret Protection**: `waba.credentialRef` is decrypted in memory only inside the worker right before Meta HTTP POST; logs redact Bearer tokens (`sanitizeFailureMessage`).

---

## 10. Testing Strategy

- **Database / RLS tests**: Verify new `campaigns` dispatch columns, `(tenantId, messageId)` index, and `trg_prevent_campaign_recipient_snapshot_mutation` compatibility with `QUEUED -> PROCESSING -> SENT -> DELIVERED -> READ` / `FAILED` / `UNKNOWN` updates.
- **API integration tests**: `POST /dispatch`, `/pause`, `/resume`, `/cancel` RBAC, CSRF, `409` on unmaterialized/unapproved campaigns, cross-tenant `404` isolation.
- **Worker integration tests (real PostgreSQL + Redis + mocked `WorkerMetaSender`)**:
  - Duplicate `dispatch-campaign` jobs & concurrent orchestrator workers (lease exclusivity).
  - Expired `dispatchLeaseExpiresAt` takeover after simulated worker crash.
  - Recipient-level idempotency (`Message.idempotencyKey` conflict recovery).
  - Live consent revoked _after_ snapshot (skipped at orchestrator & cancelled at outbound worker).
  - `AMBIGUOUS_TIMEOUT` / `META_ACCEPT_PERSIST_FAILED` -> `UNKNOWN` (zero retries).
  - Meta 4xx (`PERMANENT`) vs 5xx (`TRANSIENT`) vs 429 (`RATE_LIMITED`).
  - Campaign `PAUSED` / `CANCELLED` mid-batch halting remaining `PENDING` recipients.
  - Webhook `sent`/`delivered`/`read`/`failed` + duplicate webhook deduplication syncing `CampaignRecipient`.
  - Redis outage recovery (`recoverTenantOutboundDispatches` + campaign recovery sweep).

---

## 11. Subphase Implementation Roadmap

```mermaid
flowchart LR
    P1042["10.4.2 Durable Campaign Dispatch Engine"] --> P1043["10.4.3 Meta Outbound Integration"]
    P1043 --> P1044["10.4.4 Pause, Resume, Cancel, Scheduling & Recovery"]
    P1044 --> P1045["10.4.5 Delivery Tracking, Realtime Progress & Reporting"]
```

| Subphase                                                     | Scope                                                                                                                                                   | Expected Files / Modules                                                                                                                            | DB Changes                                                                                         | Excluded                                  | Acceptance Criteria                                                                                                                                                       |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **10.4.2: Durable Campaign Dispatch Engine**                 | `campaign-dispatch` queue, lease claiming, bounded `PENDING` batching, `Message` creation with idempotency keys, `POST /campaigns/:id/dispatch`         | `shared-config`, `shared-types`, `campaigns.routes/controller/service/repository`, `apps/worker/src/queues/campaign-dispatch.queue.ts`, `worker.ts` | Migration: `campaigns` dispatch lease columns + `campaign_recipients(tenant_id, message_id)` index | Pause/resume, scheduler cron, frontend UI | `POST /dispatch` transitions `COMPLETED`-materialized `DRAFT` to `QUEUED`; orchestrator creates `Message`s idempotently; concurrent workers & crash lease recovery tested |
| **10.4.3: Meta Outbound Integration**                        | Snapshot template variable substitution, per-WABA rate limit + queue priority, `Message -> CampaignRecipient` sync in `outbound-message.queue.ts`       | `outbound-message.queue.ts`, `campaign-template-params.ts`, `messages.dispatcher.ts`, `worker.ts`                                                   | None                                                                                               | Scheduling cron, pause/resume UI          | Template parameters resolved from `snapshotJson`; live consent rechecked before send; `AMBIGUOUS_TIMEOUT -> UNKNOWN`; `CampaignRecipient` synced on send/fail/cancel      |
| **10.4.4: Pause, Resume, Cancel, Scheduling & Recovery**     | `POST /pause`, `/resume`, `/cancel`, due `SCHEDULED` campaign poller, expired dispatch lease + Redis outage recovery in `server.ts`                     | `campaigns.routes/controller/service/repository`, `messages.repository.ts`, `apps/api/src/server.ts`, `campaign-dispatch.queue.ts`                  | None (uses `pausedAt`, `dispatchLeaseExpiresAt` from 10.4.2)                                       | Angular analytics UI                      | Pausing/cancelling halts remaining `PENDING` rows; due `SCHEDULED` campaigns dispatch automatically; crash & Redis outage recover cleanly                                 |
| **10.4.5: Delivery Tracking, Realtime Progress & Reporting** | Webhook `CampaignRecipient` sync in `meta-webhook.queue.ts`, throttled `campaign.progress.updated` `OutboxEvent` -> Socket.IO, Angular live progress UI | `meta-webhook.queue.ts`, `socket.server.ts`, `shared-types`, `apps/web/src/app/features/campaigns/`                                                 | None                                                                                               | N/A                                       | Webhooks update `CampaignRecipient` (`DELIVERED`, `READ`, `FAILED`); `CampaignDetailComponent` shows live counts & dispatch/pause/cancel controls                         |

- **Parallelization**: Once 10.4.2's migration and `campaign-dispatch` contract land, `meta-webhook.queue.ts` `CampaignRecipient` sync (10.4.5 backend) and `campaign-template-params.ts` (10.4.3) can be developed in parallel; API/worker recovery (10.4.4) and Angular UI (10.4.5 frontend) must follow sequentially.

---

## 12. Risks & Unresolved Questions

1. **Unresolved Question — Media Header & Dynamic Button Templates**: Phase 10.3 UI does not collect media URLs/IDs for `IMAGE`/`VIDEO`/`DOCUMENT` template headers. Should Phase 10.4.2/10.4.3 reject non-text header templates at `POST /dispatch` until media attachment UI is added?
2. **Risk — Inbox vs. Campaign Contention**: Bulk campaigns share `outbound-messages`. Mitigated via BullMQ `priority` (`1` vs `10`) and per-WABA rate budgets, but should be load-tested.
3. **Risk — Recovery Sweep Throughput**: `recoverTenantOutboundDispatches` currently processes `take: 50` messages per tenant per 60s; large Redis outages will need a higher recovery batch limit or dedicated campaign sweep.
4. **Unresolved Question — Campaign Completion Timing**: Should a campaign transition from `RUNNING -> COMPLETED` as soon as all `PENDING` recipients are handed to `outbound-messages`, or only after all `QUEUED`/`PROCESSING` `Message`s reach terminal states (`SENT`/`DELIVERED`/`READ`/`FAILED`/`CANCELLED`/`UNKNOWN`)? Recommended: transition to `COMPLETED` once `PENDING + QUEUED + PROCESSING == 0` (evaluated after each recipient outcome & periodic sweep).

---

## 13. Final Architectural Recommendation

Proceed with **Phase 10.4.2** using the **Orchestrator (`campaign-dispatch`) + Shared Phase 8 Execution (`outbound-messages`)** pattern. It eliminates duplicate Meta/consent/retry/recovery logic, preserves strict RLS and `AMBIGUOUS_TIMEOUT -> UNKNOWN` safety, and requires only 4 nullable columns on `campaigns` plus 1 index on `campaign_recipients`.

---

## Architecture Review Corrections

### F1. BullMQ Job ID and Continuation Safety

- **Original Issue**: Proposing `camp-dispatch-{campaignId}` for both initial dispatch and continuation jobs causes BullMQ v6 (`^6.7.10`) to silently ignore continuation or resume jobs when a completed job with that `jobId` is still retained in Redis (`removeOnComplete: { count: 1000 }`).
- **Revised Decision**:
  - **Initial dispatch job ID**: `camp-dispatch-${campaignId}-gen-${dispatchGeneration}-start`.
  - **Continuation job ID**: `camp-dispatch-${campaignId}-gen-${dispatchGeneration}-after-${lastCursorId}`.
  - **Resume / Recovery job ID**: Increment `dispatch_generation` atomically in PostgreSQL first, then enqueue `camp-dispatch-${campaignId}-gen-${newGen}-after-${cursorOrStart}`.
  - **Retention policy**: `removeOnComplete: { count: 1000 }`, `removeOnFail: { count: 5000 }` (matching `apps/api/src/modules/messages/messages.dispatcher.ts`).
  - **Database idempotency**: Never rely on BullMQ `jobId` alone. Orchestrator queries `status = 'PENDING' AND id > cursorId`, checks `dispatchOwnerId` + `dispatchGeneration` under `FOR UPDATE`, and creates `Message` with `idempotencyKey = campaign:${campaignId}:recipient:${recipientId}` (`@@unique([tenantId, idempotencyKey])`).
  - **Lost Redis ack**: `Campaign` remains `QUEUED` with `dispatch_enqueued_at = NULL`; if recovery re-enqueues with the same `gen-${dispatchGeneration}-start` `jobId`, BullMQ deduplicates it safely while the worker processes the DB state.
- **Relevant Source Files**: `apps/api/package.json` (`bullmq ^6.7.10`), `apps/worker/package.json`, `apps/api/src/modules/messages/messages.dispatcher.ts`, `prisma/schema.prisma`.
- **Test Implications**: Verify multi-batch continuation jobs execute when `removeOnComplete` retains prior batch jobs; verify lost-ack re-enqueue does not duplicate messages.
- **Remaining Risks**: None if `dispatchGeneration` is incremented on every lease takeover and resume.

### F2. Durable Campaign Enqueue and Recovery (Included in Phase 10.4.2)

- **Original Issue**: Deferring Redis outage / lost-enqueue recovery to Phase 10.4.4 leaves Phase 10.4.2 vulnerable to stranded `QUEUED` campaigns if PostgreSQL commits and Redis enqueue fails.
- **Revised Decision**: Include durable enqueue recovery in **Phase 10.4.2** using **DB State (`dispatch_enqueued_at`) + Periodic 60s Recovery Sweep** (matching the verified Phase 8 `Message.dispatchedAt` + `server.ts` pattern, rather than adding a separate campaign outbox poller):
  - `POST /dispatch` commits `status = 'QUEUED'`, `dispatch_enqueued_at = NULL`, `dispatch_generation = dispatch_generation + 1`.
  - After commit, API enqueues onto `campaign-dispatch` and sets `dispatch_enqueued_at = NOW()`.
  - The 60s sweep in `apps/api/src/server.ts` scans active tenants for: (a) `status = 'QUEUED' AND dispatch_enqueued_at IS NULL` (or `QUEUED` stale `updatedAt < now - 60s`), and (b) `status = 'RUNNING' AND dispatch_lease_expires_at <= NOW()`, re-enqueuing them onto `campaign-dispatch`.
- **Recovery Scenarios**:
  - _Redis unavailable on dispatch / API crash after DB commit_: `dispatch_enqueued_at` remains `NULL`; 60s sweep enqueues when Redis returns.
  - _Worker crash before claim_: Campaign stays `QUEUED`; sweep re-enqueues with next `dispatchGeneration` if stale.
  - _Worker crash after claim_: `dispatch_lease_expires_at` expires (30s); sweep or another worker steals ownership (`dispatchGeneration + 1`) and resumes remaining `PENDING` rows.
  - _Redis ack lost after enqueue_: Worker processes job; if sweep also fires, `jobId` + DB `FOR UPDATE` lease prevents duplicate execution.
- **Relevant Source Files**: `apps/api/src/server.ts`, `apps/api/src/modules/messages/messages.repository.ts`.
- **Test Implications**: Test DB commit with mocked Redis failure followed by recovery sweep completion.
- **Remaining Risks**: Up to 60s recovery latency after Redis outage (acceptable and consistent with Phase 8).

### F3. Campaign Completion Semantics

- **Original Issue**: Completion criteria needed explicit separation between dispatch completion and WhatsApp delivery/read outcomes.
- **Revised Decision**:
  - Distinct lifecycle events: `materialization COMPLETED` -> `campaign QUEUED` -> `recipient QUEUED` -> `Message PROCESSING` (submitted to Meta) -> `SENT` (Meta accepted `wamid`) -> `DELIVERED` -> `READ` (or `FAILED` / `UNKNOWN` / `SKIPPED` / `CANCELLED`).
  - **Completed Dispatch Rule**: Campaign transitions `RUNNING -> COMPLETED` when `COUNT(*) FROM campaign_recipients WHERE campaign_id = $id AND status IN ('PENDING', 'QUEUED', 'PROCESSING') == 0`.
  - `COMPLETED` strictly means **all recipients finished dispatch processing** (`SENT`, `DELIVERED`, `READ`, `FAILED`, `SKIPPED`, `UNKNOWN`, or `CANCELLED`); it does **not** guarantee 100% delivery. Partial `FAILED`, `SKIPPED`, and `UNKNOWN` counts remain visible in `GET /stats`, and late `DELIVERED`/`READ` webhooks continue updating `CampaignRecipient` monotonically after `Campaign` reaches `COMPLETED`.
- **Relevant Source Files**: `apps/api/src/modules/campaigns/campaigns.repository.ts` (`getCampaignStats`, `INTERNAL_CAMPAIGN_STATUS_TRANSITIONS`).
- **Test Implications**: Verify campaign reaches `COMPLETED` with mixed `SENT` + `FAILED` + `SKIPPED` + `UNKNOWN` recipients, and `DELIVERED`/`READ` webhooks still advance recipients afterward.

### F4. Lease Ownership and Monotonic Fencing

- **Original Issue**: `dispatchOwnerId` alone without a monotonic fencing token (`dispatchGeneration`) cannot fence stale continuation jobs or slow transactions after lease expiry.
- **Revised Decision**:
  - Add `dispatch_generation INT NOT NULL DEFAULT 0` on `campaigns` alongside `dispatch_owner_id`, `dispatch_lease_expires_at`, `paused_at`, `dispatch_error`, and `dispatch_enqueued_at`.
  - **Lease parameters**: `30_000 ms` lease duration; renewed at every bounded batch commit (batch size 50–100, typically `< 2s`).
  - **Takeover**: Expired lease (`dispatch_lease_expires_at <= NOW()`) atomically sets `dispatch_owner_id = newUuid`, `dispatch_generation = dispatch_generation + 1`, `dispatch_lease_expires_at = NOW() + 30s`.
  - **Fencing**: Every batch transaction, continuation job payload/`jobId`, and finalization transaction validates `status === 'RUNNING' && dispatchOwnerId === ownerId && dispatchGeneration === expectedGen`. On renewal/ownership failure, the stale worker aborts immediately without overwriting the newer owner's state.
  - **Orphaned Messages**: Any `Message` created before a crash is recovered by `recoverTenantOutboundDispatches` (reconciled to `SENT` or `UNKNOWN`, or re-enqueued if `QUEUED`).
- **Test Implications**: Test stale worker batch write rejection after lease takeover and stale continuation job rejection.

### F5. Consistent Message-Recipient Status Synchronization

- **Original Issue**: `outbound-message.queue.ts`, `meta-webhook.queue.ts`, and `recoverTenantOutboundDispatches` do not synchronize `Message` outcomes back to `CampaignRecipient`.
- **Revised Decision**: Introduce a shared helper/service `syncCampaignRecipientFromMessage(tx, tenantId, params)` (in `packages/database` or shared repository module) invoked inside the **same** tenant-scoped `tx` by all three callers:
  - **Monotonic Rank Map**: `PENDING(0) < QUEUED(1) < PROCESSING(2) < SENT(3) < DELIVERED(4) < READ(5)`. Terminal failure/cancel/unknown states (`FAILED`, `CANCELLED`, `UNKNOWN`) are only applied when current rank `< DELIVERED(4)` and current status is not already `FAILED`/`CANCELLED`/`UNKNOWN`.
  - A delayed `SENT` event (`rank 3`) never overwrites `DELIVERED(4)` or `READ(5)`.
  - Atomic update scoped by `{ tenantId, messageId }` (backed by `@@unique([tenantId, messageId])` on `campaign_recipients`), updating only status/error/timestamps so `trg_prevent_campaign_recipient_snapshot_mutation` is always respected.
- **Relevant Source Files**: `apps/worker/src/queues/outbound-message.queue.ts`, `apps/worker/src/queues/meta-webhook.queue.ts`, `apps/api/src/modules/messages/messages.repository.ts`.
- **Test Implications**: Test out-of-order `SENT` after `DELIVERED`/`READ`, duplicate webhook events, and cross-tenant isolation.

### F6. Template Compatibility

- **Original Issue**: Phase 10.3 UI only collects `configJson.templateVariables` (`{{1}}`, `{{2}}`, ...) and does not configure media headers or dynamic URL buttons.
- **Revised Decision**:
  - **Supported in initial release**: `APPROVED` templates with absent or `TEXT` `HEADER`, `BODY`, optional `FOOTER`, and static `BUTTONS`, with all `{{N}}` variables mapped in `configJson.templateVariables`.
  - **Rejected at `POST /dispatch` (HTTP `422`)**: Unapproved templates, media headers (`IMAGE`/`VIDEO`/`DOCUMENT`/`LOCATION`), dynamic URL buttons (`{{N}}` in button URL), or missing/unmapped required `{{N}}` parameters. Never silently omit required headers, buttons, or parameters.
- **Relevant Source Files**: `apps/web/src/app/features/campaigns/campaign-status-badge.ts` (`parseTemplatePreview`), `apps/api/src/modules/campaigns/campaigns.repository.ts`.

### F7. Revised Phase Boundaries

- **Phase 10.4.2 (Durable Campaign Dispatch Engine)**: Includes `campaigns` lease/fencing/enqueue columns, `campaign_recipients(tenant_id, message_id)` unique index, `POST /dispatch`, `campaign-dispatch` queue + continuation job IDs, `dispatchGeneration` fencing, 60s `server.ts` recovery sweep, `CampaignRecipientSyncService`, and orchestrator `CANCELLED` check.
- **Phase 10.4.3 (Meta Outbound Integration)**: Enables actual Meta template sending only with: final live consent revalidation (`outbound-message.queue.ts`), `Message.idempotencyKey`, safe Meta error classification, `AMBIGUOUS_TIMEOUT` -> `UNKNOWN` protection, per-WABA rate limiting + BullMQ priority, and pre-send `Campaign.status === 'CANCELLED'` check.
- **Phase 10.4.4**: `POST /pause`, `/resume`, `/cancel` endpoints + UI controls, and due `SCHEDULED` campaign poller.
- **Phase 10.4.5**: Webhook `CampaignRecipient` delivery sync, throttled `campaign.progress.updated` realtime `OutboxEvent`s, and Angular live progress UI.

### F8. Source-Verified Facts vs. Proposed Behavior

- **Verified in source**: `bullmq` is `^6.7.10` (`apps/api/package.json`, `apps/worker/package.json`); `INTERNAL_CAMPAIGN_STATUS_TRANSITIONS` (`campaigns.repository.ts:61-71`) already supports `QUEUED`, `RUNNING`, `PAUSED`, `COMPLETED`, `CANCELLED`, `FAILED`; `Message` has `@@unique([tenantId, idempotencyKey])` (`schema.prisma:582`); `CampaignRecipient` currently has `@@unique([campaignId, contactId])` (`schema.prisma:674`) but **lacks** `@@unique([tenantId, messageId])`; existing `server.ts` recovery covers `Message` only, **not** `Campaign` or `CampaignRecipient`.
- **Proposed**: `Campaign` dispatch columns (`dispatch_owner_id`, `dispatch_generation`, `dispatch_lease_expires_at`, `dispatch_enqueued_at`, `paused_at`, `dispatch_error`), `CampaignRecipient` `@@unique([tenantId, messageId])`, `campaign-dispatch` queue, `syncCampaignRecipientFromMessage`, and template compatibility validator.

---

## Final Summary Reference

1. **Final Recommended Architecture**: Lease-and-generation-fenced `campaign-dispatch` orchestrator + shared Phase 8 `outbound-messages` execution + `syncCampaignRecipientFromMessage` + 60s DB recovery sweep.
2. **Revised Implementation Order**: `10.4.2` (durable dispatch + recovery + sync service) -> `10.4.3` (Meta send + template params + per-WABA rate limit) -> `10.4.4` (pause/resume/cancel + scheduler) -> `10.4.5` (webhook/realtime progress UI).
3. **Database Changes Required**:
   - `campaigns`: `dispatch_owner_id` (`UUID?`), `dispatch_generation` (`INT DEFAULT 0`), `dispatch_lease_expires_at` (`TIMESTAMPTZ?`), `dispatch_enqueued_at` (`TIMESTAMPTZ?`), `paused_at` (`TIMESTAMPTZ?`), `dispatch_error` (`VARCHAR(500)?`), index `(status, dispatch_lease_expires_at)`.
   - `campaign_recipients`: `@@unique([tenantId, messageId])`.
4. **BullMQ Design**: `campaign-dispatch` (`camp-dispatch-{id}-gen-{gen}-start` / `-after-{cursor}`) + existing `outbound-messages` (priority `1` direct vs `10` campaign, `attempts: 5`, exponential backoff + jitter).
5. **Recovery Design**: `dispatch_enqueued_at IS NULL` + expired `dispatch_lease_expires_at <= NOW()` swept every 60s in `server.ts` (Phase 10.4.2), paired with `recoverTenantOutboundDispatches` syncing `CampaignRecipient`.
6. **Lease & Fencing Design**: `30s` lease, batch-commit renewal, monotonic `dispatchGeneration` checked on every batch, continuation job, and finalization.
7. **Message Status Sync Design**: Single `syncCampaignRecipientFromMessage` helper enforcing monotonic rank progression across worker, webhook, and recovery transactions.
8. **Template Compatibility Matrix**: `APPROVED` + `TEXT`/no header + `BODY` + optional `FOOTER` + static `BUTTONS` + mapped `{{N}}` variables allowed; media headers, dynamic URL buttons, and missing variables rejected (`422`) at `POST /dispatch`.
9. **Final Unresolved Questions**: Only whether media-header template attachment UI will be scoped for a later Phase 10.5+ enhancement (meanwhile rejected cleanly at `POST /dispatch`).

---

## Final Architecture Corrections (F9 & F10)

### F9. Prevent Accidental Live Sending in Phase 10.4.2

- **Verified Risk in Source Code**:
  - `apps/api/src/modules/messages/messages.repository.ts` (`recoverTenantOutboundDispatches`, lines 763–774) sweeps **every 60 seconds** (`apps/api/src/server.ts:120`) for `Message` rows where `direction = OUTBOUND`, `status = QUEUED`, `metaMessageId IS NULL`, and `dispatchedAt IS NULL`, and automatically enqueues them onto `outbound-messages`.
  - `apps/worker/src/queues/outbound-message.queue.ts` immediately claims `QUEUED -> PROCESSING` and submits to Meta Cloud API.
  - Therefore, creating `Message(status: QUEUED)` in Phase 10.4.2—even without calling `outboundMessageQueue.enqueue()`—would cause `recoverTenantOutboundDispatches` to trigger **real WhatsApp sending** before Phase 10.4.3 is built.
- **Comparison of Non-Sending Approaches**:
  1. _Create `Message` with a boolean `dispatchHold` flag_: **Rejected** — brittle; any query forgetting the flag (including existing `recoverTenantOutboundDispatches`) would accidentally send.
  2. _Separate `campaign_dispatch_outbox` table_: **Unnecessary** — duplicates state already modeled on `CampaignRecipient`.
  3. _Prepare `CampaignRecipient` in Phase 10.4.2 without creating `Message` rows (`CampaignRecipient.status = QUEUED`, `messageId = NULL`, `queuedAt = NOW()`)_: **RECOMMENDED** — zero `Message` rows exist in Phase 10.4.2, so neither `outbound-messages` nor `recoverTenantOutboundDispatches` can ever submit anything to Meta.
- **Revised Phase 10.4.2 vs. Phase 10.4.3 Boundary**:
  - **Phase 10.4.2 (Non-Sending Durable Dispatch Engine)**:
    - Claims `Campaign` (`QUEUED -> RUNNING`) using `dispatchOwnerId`, `dispatchGeneration` fencing, and 30s `dispatchLeaseExpiresAt`.
    - Recovers `QUEUED` (`dispatchEnqueuedAt IS NULL`) and expired `RUNNING` campaigns via 60s `server.ts` sweep.
    - Processes bounded `PENDING` keyset batches (`id > cursorId`), rechecks live consent (`SKIPPED` if opted out/archived), and marks eligible recipients as `CampaignRecipient.status = QUEUED` (`queuedAt = NOW()`, `messageId = NULL`).
    - **Strictly excluded from Phase 10.4.2**: Creating `Message` rows, enqueuing `outbound-messages`, or calling `MetaGraphClient`.
  - **Phase 10.4.3 (Explicit Live-Send Enablement Boundary)**:
    - Validates template compatibility (`F6`), enforces final live consent (`outbound-message.queue.ts`), enforces `Message.idempotencyKey = campaign:${campaignId}:recipient:${recipientId}`, adds `Campaign.status === 'CANCELLED'` pre-send check, adds per-WABA rate limiting + BullMQ priority, implements `syncCampaignRecipientFromMessage`, and **only then** creates `Message(status: QUEUED)` and enqueues `outbound-messages`.

```mermaid
flowchart LR
    P1042["Phase 10.4.2: Non-Sending Orchestrator\nCampaign QUEUED -> RUNNING\nRecipient PENDING -> QUEUED (messageId = NULL) or SKIPPED"] --> Gate{"Phase 10.4.3 Audit Gate\nConsent + Template + Idempotency + WABA Rate Limit"}
    Gate --> P1043["Phase 10.4.3: Live Send Handoff\nCreate Message(QUEUED) + Link messageId\nEnqueue outbound-messages (priority 10)"]
    P1043 --> Meta["Outbound Worker -> Meta Cloud API\nSYNC CampaignRecipient (PROCESSING/SENT/FAILED/UNKNOWN)"]
    Meta --> Webhook["Meta Webhook -> DELIVERED / READ / FAILED\nResolves UNKNOWN if wamid correlated"]
```

### F10. `UNKNOWN` Status Must Be Resolvable

- **Verified Existing `Message` State Machine (`apps/worker/src/queues/meta-webhook.queue.ts:23-33, 134-146`)**:
  - `STATUS_RANK` assigns `UNKNOWN: -1`, `FAILED: -1`, `CANCELLED: -1`, `QUEUED: 0`, `PROCESSING: 1`, `ACCEPTED: 2`, `SENT: 3`, `DELIVERED: 4`, `READ: 5`.
  - In `applyStatusWebhook`, when `message.status === UNKNOWN` (`currentRank = -1`), a verified Meta webhook for `(metaMessageId, tenantId)` with `SENT` (`3 > -1`), `DELIVERED` (`4 > -1`), `READ` (`5 > -1`), or `FAILED` (`currentRank < 4`) advances `Message.status` monotonically.
  - **Verified Limitation**: `applyStatusWebhook` looks up `Message` by `{ metaMessageId, tenantId }`. If `Message` entered `UNKNOWN` due to `AMBIGUOUS_TIMEOUT` before Meta's HTTP 200 body returned `wamid`, `metaMessageId` is `NULL`, so a late webhook cannot correlate it unless `metaMessageId` was persisted; when `metaMessageId` _is_ present (or populated), webhook resolution succeeds automatically.
- **Required `CampaignRecipient` Synchronization Rules (`syncCampaignRecipientFromMessage`)**:
  - `UNKNOWN` is an **unresolved** state (rank `-1`), **NOT** a terminal state.
  - Verified tenant-correlated Meta webhooks (`SENT`, `DELIVERED`, `READ`, `FAILED`) **must** resolve `UNKNOWN` on both `Message` and `CampaignRecipient`.
  - `UNKNOWN` **must never** trigger an automatic blind resend (transitions `UNKNOWN -> PENDING | QUEUED | PROCESSING` are forbidden).
  - `FAILED`, `SKIPPED`, and `CANCELLED` are **terminal** (never overwritten by `SENT`, `DELIVERED`, `READ`, or `UNKNOWN`).
  - `SENT -> DELIVERED -> READ` is strictly monotonic (a delayed `SENT` never overwrites `DELIVERED` or `READ`; `DELIVERED` never overwrites `READ`; `FAILED` cannot overwrite `DELIVERED` or `READ`).
  - Duplicate webhook events are deduplicated via `MessageEvent (tenant_id, provider_event_id)` and monotonic rank checks.

#### `CampaignRecipientStatus` Transition Table

| Current State | Classification                | Allowed Next States                                                            | Disallowed / Guarded Transitions                                   |
| ------------- | ----------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `PENDING`     | Initial (Materialized)        | `QUEUED`, `SKIPPED`, `CANCELLED`                                               | Never jumps directly to `SENT`/`DELIVERED`                         |
| `QUEUED`      | Prepared / Enqueued           | `PROCESSING`, `CANCELLED`, `FAILED`, `SKIPPED`                                 | Never regresses to `PENDING`                                       |
| `PROCESSING`  | In-Flight Meta Submit         | `SENT`, `FAILED`, `CANCELLED`, `UNKNOWN`                                       | Never regresses to `PENDING`/`QUEUED`                              |
| `UNKNOWN`     | **Unresolved (Ambiguous)**    | `SENT`, `DELIVERED`, `READ`, `FAILED` _(via verified correlated webhook only)_ | **Never** auto-retried (`PENDING`/`QUEUED`/`PROCESSING` forbidden) |
| `SENT`        | Meta Accepted                 | `DELIVERED`, `READ`, `FAILED`                                                  | Never regresses to `PENDING`/`QUEUED`/`PROCESSING`/`UNKNOWN`       |
| `DELIVERED`   | Delivered                     | `READ`                                                                         | Never regresses to `SENT`/`FAILED`/`UNKNOWN`                       |
| `READ`        | **Terminal (Read)**           | _(none)_                                                                       | All downgrades blocked                                             |
| `FAILED`      | **Terminal (Failed)**         | _(none)_                                                                       | Never overwritten by `SENT`/`DELIVERED`/`READ`/`UNKNOWN`           |
| `SKIPPED`     | **Terminal (Consent/Policy)** | _(none)_                                                                       | Never dispatched or overwritten                                    |
| `CANCELLED`   | **Terminal (Cancelled)**      | _(none)_                                                                       | Never dispatched or overwritten                                    |

### Additional Testing Requirements for F9 & F10

- **Phase 10.4.2 test**: Run full campaign dispatch and assert `0` rows created in `messages`, `0` jobs added to `outbound-messages`, and `0` calls to `MetaGraphClient`, even after running `recoverTenantOutboundDispatches`.
- **Phase 10.4.3 / 10.4.5 tests**:
  - Simulate `Message` + `CampaignRecipient` entering `UNKNOWN`, followed by a verified tenant-scoped webhook (`sent`, `delivered`, `read`, `failed`) resolving `UNKNOWN` monotonically.
  - Verify cross-tenant or unmatched `metaMessageId` webhooks cannot resolve `UNKNOWN`.
  - Verify delayed `SENT` webhook after `DELIVERED`/`READ` is ignored cleanly.

---

## Final Architecture Audit Addition (F11)

### F11. Resolve `UNKNOWN` When the Original Meta HTTP Response Was Lost

- **Verified Problem in Current Source Code**:
  - `apps/worker/src/queues/outbound-message.queue.ts` (`lines 368–379`) marks `Message.status = UNKNOWN` with `metaMessageId = NULL` on `AMBIGUOUS_TIMEOUT` / `AMBIGUOUS_NETWORK`.
  - `apps/worker/src/queues/meta-webhook.queue.ts` (`lines 100–103`) currently looks up `Message` solely via `where: { metaMessageId, tenantId }`. If Meta accepted the message before the HTTP response timed out, `metaMessageId` is `NULL`, so the subsequent verified status webhook (`sent`/`delivered`/`read`/`failed`) cannot correlate the `wamid` to the `UNKNOWN` `Message`.
- **Verified Meta Cloud API Support (`META_GRAPH_API_VERSION=v27.0` in `.env`)**:
  - Official Meta WhatsApp Cloud API supports `biz_opaque_callback_data` (arbitrary opaque string, **max 512 characters**) as an optional top-level property on `POST /{phoneNumberId}/messages`.
  - Meta echoes `biz_opaque_callback_data` unchanged inside `entry[].changes[].value.statuses[].biz_opaque_callback_data` on outbound message status webhooks (`sent`, `delivered`, `read`, `failed`).
  - _Limitation_: `biz_opaque_callback_data` is echoed on outbound status webhooks only (not inbound user reply payloads), and if Meta never accepted the request (e.g., pre-connect failure) or a legacy message was sent without it, no status webhook will arrive.
- **Proposed Correlation Design**:
  1. **Pre-send correlation token**: Add `correlationToken String? @map("correlation_token") @db.VarChar(128)` on `Message` with `@@unique([tenantId, correlationToken])` (nullable for backward compatibility with existing rows). Before calling Meta, the outbound message creation / claim step ensures `correlationToken = msg:${message.id}` (40 chars, well within 512 chars; contains no secrets or raw PII).
  2. **Outbound Meta payload**: Extend `SendTemplateMessageInput` / `SendTextMessageInput` (`apps/api/src/modules/meta/meta.client.ts`) and `WorkerMetaSender` (`apps/worker/src/meta/meta-sender.ts`) to pass `biz_opaque_callback_data: input.bizOpaqueCallbackData` when present.
  3. **Signature-verified & tenant-safe webhook fallback (`apps/worker/src/queues/meta-webhook.queue.ts`)**:
     - Webhook signature (`X-Hub-Signature-256`) and tenant resolution (`PhoneNumber.metaPhoneNumberId` / `WABA`) remain unchanged and authoritative; `biz_opaque_callback_data` is **never** trusted to select `tenantId`.
     - Inside `applyStatusWebhook` (`runWithWorkerTenantContext(db, tenantId, ...)`):
       1. First query `tx.message.findFirst({ where: { tenantId, metaMessageId } })`.
       2. If not found and `typeof st['biz_opaque_callback_data'] === 'string' && st['biz_opaque_callback_data'].trim().length > 0`, fall back to `tx.message.findFirst({ where: { tenantId, correlationToken: st['biz_opaque_callback_data'].trim(), direction: MessageDirection.OUTBOUND, metaMessageId: null } })`.
       3. If still not found, ignore safely (no arbitrary `Message` update).
       4. If matched via `correlationToken`, backfill `metaMessageId: st.id` in the same atomic `tx.message.update` that advances `Message.status` (`UNKNOWN -> SENT | DELIVERED | READ | FAILED`) and invokes `syncCampaignRecipientFromMessage(tx, tenantId, ...)`.
  4. **Monotonicity, Idempotency & No Blind Resend**:
     - `MessageEvent (tenant_id, provider_event_id)` deduplicates duplicate webhooks.
     - `STATUS_RANK` (`UNKNOWN: -1`, `SENT: 3`, `DELIVERED: 4`, `READ: 5`) ensures `UNKNOWN` resolves forward, delayed `SENT` never overwrites `DELIVERED`/`READ`, and `UNKNOWN` never triggers `PENDING`/`QUEUED`/`PROCESSING` re-enqueue.
- **Phase Ownership**:
  - **Phase 10.4.2** remains strictly **non-sending** (no `Message` creation, no `outbound-messages` enqueue, no Meta API calls).
  - **Phase 10.4.3** (the live-send boundary) owns `messages.correlation_token` migration, `MetaGraphClient` `biz_opaque_callback_data` forwarding, and `meta-webhook.queue.ts` correlation fallback + `CampaignRecipient` sync.
- **Required F11 Test Scenarios (Phase 10.4.3)**:
  - Meta accepts message -> HTTP timeout (`UNKNOWN`, `metaMessageId: null`) -> verified `sent` webhook with `biz_opaque_callback_data` backfills `metaMessageId` and resolves `Message` + `CampaignRecipient` to `SENT`.
  - Same timeout scenario resolved directly by `delivered`, `read`, or `failed` webhook.
  - Duplicate correlated webhook (idempotent via `MessageEvent`).
  - Invalid / unmatched `biz_opaque_callback_data` ignored safely.
  - Cross-tenant `biz_opaque_callback_data` attempt rejected by `tenantId` scoping + RLS.
  - Delayed `sent` webhook after `DELIVERED` or `READ` does not downgrade status.
  - `UNKNOWN` message is never auto-re-enqueued by `recoverTenantOutboundDispatches`.

---

## Final Architecture Verdict

**APPROVED** — Phase 10.4.1 architecture is complete, source-verified, and ready for **Phase 10.4.2** implementation (strictly non-sending durable dispatch engine), followed by **Phase 10.4.3** (live Meta send with `biz_opaque_callback_data` `UNKNOWN` correlation, consent revalidation, per-WABA rate limiting, and `CampaignRecipient` sync).
