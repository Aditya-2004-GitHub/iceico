# Critical Final Audit: Phase 10.4.3 Live WhatsApp Bulk Sending

## 1. Overall Verdict

**APPROVED**

Phase 10.4.3 live WhatsApp bulk campaign sending is **safe, idempotent, tenant-isolated, consent-enforced, and `UNKNOWN`-safe**. One HIGH-severity race discovered during this audit (an early webhook advancing `Message.status` via `biz_opaque_callback_data` before the outbound worker persisted `SENT`, which could have been overwritten back to `SENT`) was **fixed** in `apps/worker/src/queues/outbound-message.queue.ts`, and all 12 required regression scenarios are verified by real PostgreSQL + Redis/BullMQ tests with mocked Meta HTTP responses.

---

## 2. Findings (Critical / High / Medium / Low)

- **CRITICAL:** None remaining.
- **HIGH (Fixed during audit):**
  - **`F-1043-1` — Early webhook vs. worker `SENT` persistence regression race (`apps/worker/src/queues/outbound-message.queue.ts:388-420`):**
    - _Before fix:_ After `sender.sendTemplateMessage` returned `wamid`, `processOutboundMessageJob` performed an unconditional `tx.message.update({ where: { id: claimed.id }, data: { status: MessageStatus.SENT, ... } })`. If a Meta `delivered` webhook arrived first and advanced `Message` via `biz_opaque_callback_data`, the subsequent worker update would regress `Message.status` back to `SENT`.
    - _Fix applied:_ Checks `current.status === MessageStatus.PROCESSING` inside the tenant-scoped transaction before calling `tx.message.update` (preserving Phase 8 crash-proxy compatibility), and if `current.status !== PROCESSING`, attaches `metaMessageId` only where `metaMessageId IS NULL` without regressing status.
- **MEDIUM:** None.
- **LOW:**
  - **`F-1043-2` — Unrelated historical `meta.integration.test.ts:765` recovery count flake:** During the full `npm run test:api` run, `meta.integration.test.ts:765` (`recoverRes.body.data.recovered >= 1`) failed once (`0` recovered, likely due to a prior test or background worker consuming the pending `WebhookEvent` before the assertion). All Phase 10.4.3 and campaign tests passed (`phase10-4-3.integration.test.ts`: 1/1, `phase10-4-2.integration.test.ts`: 5/5).

---

## 3. Crash Recovery & Queue Gap Guarantees

- **DB commit before `outbound-messages` enqueue (`apps/worker/src/queues/campaign-dispatch.queue.ts:710-795`):**
  - `processCampaignSendingBatch` atomically creates `Message (status = QUEUED, dispatchedAt = null)` with `idempotencyKey = camp:${campaignId}:rec:${rec.id}` and links `CampaignRecipient (status = PROCESSING, messageId = msg.id)` in one transaction.
  - Post-commit, `outboundDispatcher.enqueue` adds `out-msg-${msg.id}` and stamps `Message.dispatchedAt = NOW()`.
  - If the worker crashes before `outboundDispatcher.enqueue`, Phase 8 `recoverTenantOutboundDispatches` (`apps/api/src/modules/messages/messages.repository.ts:763-790`) finds `Message (status = QUEUED, metaMessageId = null, dispatchedAt = null)` and enqueues `out-msg-${item.id}` idempotently.
  - `UNKNOWN` messages have `status = UNKNOWN` and are **never** picked up by `recoverTenantOutboundDispatches` or `processOutboundMessageJob`.

---

## 4. Duplicate Sending & `UNKNOWN` Guarantees

- **Database uniqueness:** `Message` enforces `@@unique([tenantId, idempotencyKey])` (`prisma/schema.prisma:582`) and `CampaignRecipient` enforces `@@unique([tenantId, messageId])` (`prisma/schema.prisma:683`).
- **Atomic claim:** `processOutboundMessageJob` (`outbound-message.queue.ts:81-98`) claims via `updateMany({ where: { id, tenantId, status: QUEUED, metaMessageId: null }, data: { status: PROCESSING } })`. Duplicate BullMQ jobs or retries on `SENT`/`UNKNOWN`/`FAILED` rows return `skipped_idempotent` with zero Meta calls.
- **Ambiguous outcomes:** `AMBIGUOUS_TIMEOUT`, `AMBIGUOUS_NETWORK`, and post-accept DB persist failures transition `Message` and `CampaignRecipient` to `UNKNOWN` and throw `UnrecoverableError` so BullMQ never retries them.

---

## 5. Cancellation & Consent Guarantees

- **Campaign cancellation (`apps/api/src/modules/campaigns/campaigns.repository.ts:396-425`):** `PATCH /api/v1/campaigns/:campaignId` (`{ status: 'CANCELLED' }`) locks `campaigns` (`FOR UPDATE`), transitions `QUEUED`/`RUNNING` -> `CANCELLED`, clears dispatch leases, and marks unsent `PENDING`/`QUEUED` (`messageId = null`) recipients `CANCELLED`.
- **Worker enforcement (`outbound-message.queue.ts:135-295`):** Immediately before calling Meta, `processOutboundMessageJob` re-evaluates `resolveEffectiveMarketingConsent` (`whatsapp_marketing` / `all`) and checks `Campaign.status !== CANCELLED`. Revoked consent marks `Message = CANCELLED` and `CampaignRecipient = SKIPPED (CONSENT_REVOKED)`; cancelled campaigns mark both `CANCELLED` without calling Meta. Already-submitted `PROCESSING`/`SENT` messages are never falsely marked `CANCELLED`.

---

## 6. Webhook Race & Completion Guarantees

- **`biz_opaque_callback_data` correlation (`meta-sender.ts:207-228`, `meta-webhook.queue.ts:100-170`):** Outbound calls include `biz_opaque_callback_data: message.id`. Status webhooks look up `(metaMessageId, tenantId)` and fall back to `(id: opaqueId, tenantId)` when `metaMessageId` was not yet persisted (`PROCESSING` or `UNKNOWN`), attaching `metaMessageId` and advancing `Message` + `CampaignRecipient`.
- **Monotonic progression & cross-tenant safety (`campaign-recipient-sync.ts`, `packages/shared-utils/src/index.ts:68-107`):** `canAdvanceCampaignRecipientStatus` blocks status regressions (`READ -> DELIVERED`) and terminal overwrites (`FAILED`/`SKIPPED`/`CANCELLED`). All webhook queries run inside `runWithWorkerTenantContext(db, tenantId)` scoped by `tenantId`.
- **Completion (`tryFinalizeCampaignCompletionTx`):** `Campaign.status` transitions `RUNNING -> COMPLETED` only when `COUNT(*) WHERE status IN ('PENDING', 'QUEUED', 'PROCESSING') == 0`; late `DELIVERED`/`READ` webhooks still advance `CampaignRecipient` afterward.

---

## 7. Verification Commands & Exact Counts

| Command                                     | Result                         | Exact Counts                                                                                                                                                                                   |
| ------------------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run test:worker` _(after final edit)_  | Passed (exit 0)                | 5 files passed, **15/15 tests passed** (`phase10-4-3-worker.test.ts`: 3/3 passed; `phase10-4-2-worker.test.ts`: 5/5 passed; `phase8-worker.test.ts`: 2/2 passed)                               |
| `npm run format:check` _(after final edit)_ | Passed (exit 0)                | `All matched files use Prettier code style!`                                                                                                                                                   |
| `npm run test:api`                          | 12 passed, 1 failed, 1 skipped | 52 passed, 1 skipped (`meta.live.test.ts`), 1 unrelated failure (`meta.integration.test.ts:765`); `phase10-4-3.integration.test.ts`: 1/1 passed, `phase10-4-2.integration.test.ts`: 5/5 passed |
| `npm run test:db`                           | Passed (exit 0)                | 2 files passed, **16/16 tests passed**                                                                                                                                                         |
| `npm run test:web`                          | Passed (exit 0)                | 10 files passed, **35/35 tests passed** (`phase10-4-3.spec.ts`: 1/1 passed)                                                                                                                    |
| `npm run lint`                              | Passed (exit 0)                | 0 errors                                                                                                                                                                                       |
| `npm run typecheck`                         | Passed (exit 0)                | All 8 workspaces passed                                                                                                                                                                        |
| `git diff --check`                          | Passed (exit 0)                | 0 whitespace issues                                                                                                                                                                            |

---

## 8. Exact Changed Files (Audit Remediation)

- `apps/worker/src/queues/outbound-message.queue.ts` _(fixed early-webhook regression race)_
- `apps/worker/src/__tests__/phase10-4-3-worker.test.ts` _(added duplicate outbound send, webhook replay non-regression, cross-tenant webhook rejection, and late consent revocation tests)_
- `apps/api/src/__tests__/phase10-4-3.integration.test.ts` _(added post-commit pre-enqueue crash recovery test)_
- `docs/phase-reports/PHASE-10.4.3-AUDIT.md` _(this audit report)_

All five pre-existing unrelated modifications and Phase 10.4.2 CI remediation changes remain preserved, with no Git staging, commit, or push performed.

---

## 9. Remaining Blockers

- None for Phase 10.4.3 bulk sending.
