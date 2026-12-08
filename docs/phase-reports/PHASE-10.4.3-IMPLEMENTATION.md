# Phase 10.4.3: Live WhatsApp Bulk Campaign Sending — Implementation Report

## 1. Architecture & Implementation Decisions

Phase 10.4.3 connects the Phase 10.4.2 durable campaign dispatch engine (`campaign-dispatch` BullMQ queue) to the existing Phase 8 outbound WhatsApp messaging pipeline (`outbound-messages` BullMQ queue, `processOutboundMessageJob`, `WorkerMetaSender`, and `meta-webhook` status ingestion), without introducing a second Meta sending implementation.

- **Two-Stage `campaign-dispatch` Execution (`apps/worker/src/queues/campaign-dispatch.queue.ts`):**
  1. **Preparation Stage (`dispatchPreparedAt === null`):** Preserved intact from Phase 10.4.2 (`PENDING` -> `QUEUED` with `messageId = null` or `SKIPPED`, then stamps `dispatchPreparedAt`). When `outboundDispatcher` is provided (production `worker.ts` and Phase 10.4.3 tests), preparation completion immediately enqueues `send-start` (`trigger: 'send_continuation'`) on `campaign-dispatch`.
  2. **Sending Stage (`dispatchPreparedAt !== null`):** Claims `Campaign` under `FOR UPDATE` + `dispatchGeneration` + `dispatchOwnerId` lease fencing, processes `CampaignRecipient` rows (`status = QUEUED AND messageId IS NULL`) in bounded keyset batches (`id > sendCursorId`, `ORDER BY id ASC`, `TAKE batchSize`), re-checks live marketing consent and archive status, resolves/creates `Conversation`, renders template variables from `Campaign.configJson.templateVariables` and `CampaignRecipient.snapshotJson`, creates `Message` rows with deterministic `idempotencyKey = camp:${campaignId}:rec:${recipientId}`, atomically links `CampaignRecipient` (`status = PROCESSING`, `messageId = msg.id`), and post-commit enqueues `OutboundMessageJobPayload` onto `QUEUE_NAMES.OUTBOUND_MESSAGES` (`jobId: out-msg-${msg.id}`).

---

## 2. Database Migrations

- No new Prisma schema changes or migrations were required; Phase 10.4.3 reuses the Phase 10.4.2 schema (`Campaign` lease/generation/prepared fields and `CampaignRecipient(tenant_id, message_id)` unique index) and Phase 8 `Message` (`idempotencyKey`, `metaMessageId`, `status`) tables.

---

## 3. API & Lifecycle Changes

- **`apps/api/src/modules/campaigns/campaigns.repository.ts`:**
  - Extended `PUBLIC_CAMPAIGN_STATUS_TRANSITIONS` to allow `QUEUED -> CANCELLED` and `RUNNING -> CANCELLED` via `PATCH /api/v1/campaigns/:campaignId`.
  - When a campaign is cancelled, `dispatchOwnerId` and `dispatchLeaseExpiresAt` are cleared and unsent `PENDING`/`QUEUED` (`messageId = null`) `CampaignRecipient` rows are marked `CANCELLED`.
- **`apps/api/src/modules/messages/messages.repository.ts`:**
  - Updated `recoverTenantOutboundDispatches` so stale `PROCESSING` `Message` reconciliations (`SENT` when `metaMessageId` is present, or `UNKNOWN` when lost) also synchronize the linked `CampaignRecipient` and finalize `Campaign.status = COMPLETED` if all recipients are non-`PENDING`/`QUEUED`/`PROCESSING`.

---

## 4. Worker, Meta Integration, Idempotency & Webhook Correlation

- **Meta `biz_opaque_callback_data` (`apps/worker/src/meta/meta-sender.ts`, `outbound-message.queue.ts`, `meta-webhook.queue.ts`):**
  - `WorkerMetaSender` includes `biz_opaque_callback_data: message.id` on outbound Meta Cloud API payloads.
  - If Meta accepts a message but the worker crashes or times out (`UNKNOWN`), a subsequent status webhook carrying `biz_opaque_callback_data` correlates to `(id, tenantId)`, attaches `metaMessageId`, advances `Message.status`, and syncs `CampaignRecipient` without blind resending.
- **Recipient Sync & Completion (`apps/worker/src/queues/campaign-recipient-sync.ts`, `packages/shared-utils/src/index.ts`):**
  - Canonical monotonic rank rules (`canAdvanceCampaignRecipientStatus`) ensure `SENT -> DELIVERED -> READ` advances monotonically, `UNKNOWN` can resolve forward on webhook arrival, and terminal states (`FAILED`, `SKIPPED`, `CANCELLED`, `READ`) are never overwritten.
  - `tryFinalizeCampaignCompletionTx` transitions `Campaign` from `RUNNING` -> `COMPLETED` (`completedAt = NOW()`) **only when** `COUNT(*) WHERE status IN ('PENDING', 'QUEUED', 'PROCESSING') == 0`. Late `DELIVERED`/`READ` webhooks continue updating `CampaignRecipient` afterward.
- **Cancellation & Consent:**
  - `processOutboundMessageJob` re-checks live marketing consent (`whatsapp_marketing` / `all`) and checks `Campaign.status !== CANCELLED` immediately before calling Meta; cancelled campaigns mark `Message` + `CampaignRecipient` `CANCELLED` without calling Meta.
- **Rate Limiting:**
  - All campaign outbound messages flow through `outboundMessageWorker` (`apps/worker/src/worker.ts`) and its Redis `tenantRateLimiter` (`WORKER_TENANT_RATE_MAX_PER_MIN`, `RateLimitDeferredError` -> `moveToDelayed`) and `WorkerMetaSender` `429` / rate-limit code backoff.

---

## 5. Frontend Changes

- **`apps/web/src/app/features/campaigns/campaigns.service.ts`:** Added `dispatch(campaignId, batchSize)` calling `POST /api/v1/campaigns/:campaignId/dispatch`.
- **`apps/web/src/app/features/campaigns/campaign-detail.component.ts`:**
  - Added **Start Sending Campaign** button for eligible materialized `DRAFT`/`SCHEDULED` campaigns with an assigned template.
  - Added **Refresh Status** button, **Delivery Progress** breakdown card (`QUEUED`, `PROCESSING`, `SENT`, `DELIVERED`, `READ`, `FAILED`/`SKIPPED`/`UNKNOWN` from `stats()?.byStatus`), and **Cancel Campaign** support for `QUEUED` and `RUNNING` campaigns.

---

## 6. Changed Files

- `packages/shared-utils/src/index.ts`
- `packages/shared-types/src/index.ts`
- `apps/worker/src/meta/meta-sender.ts`
- `apps/worker/src/queues/campaign-recipient-sync.ts` _(new)_
- `apps/worker/src/queues/campaign-dispatch.queue.ts`
- `apps/worker/src/queues/outbound-message.queue.ts`
- `apps/worker/src/queues/meta-webhook.queue.ts`
- `apps/worker/src/worker.ts`
- `apps/api/src/modules/campaigns/campaigns.repository.ts`
- `apps/api/src/modules/messages/messages.repository.ts`
- `apps/web/src/app/features/campaigns/campaigns.service.ts`
- `apps/web/src/app/features/campaigns/campaign-detail.component.ts`
- `apps/worker/src/__tests__/phase10-4-3-worker.test.ts` _(new)_
- `apps/api/src/__tests__/phase10-4-3.integration.test.ts` _(new)_
- `apps/web/src/app/features/phase10-4-3.spec.ts` _(new)_
- `docs/phase-reports/PHASE-10.4.3-IMPLEMENTATION.md` _(new)_

---

## 7. Known Limitations & Deployment Requirements

- **Text-only template headers / static buttons:** Media headers and dynamic URL button parameters remain rejected at dispatch time (`422`), as established in Phase 10.4.1/10.4.2.
- **Scheduled cron trigger:** Campaigns in `SCHEDULED` status can be manually dispatched or cancelled; an automatic cron scheduler for `scheduledAt <= NOW()` is not part of Phase 10.4.3.
- **Environment:** Requires PostgreSQL (with `app_user` RLS), Redis (`REDIS_URL`), and valid Meta WABA credentials (`META_TOKEN_ENCRYPTION_KEY` / `ACCESS_TOKEN_SECRET`).
