# Phase 10.2 Implementation Report: Audience Selection & Immutable Recipient Snapshots

**Updated:** 2026-12-04

## 1. Architecture & Design

Phase 10.2 implements tenant-isolated campaign audience selection, deduplication, validation, exclusion accounting, and immutable recipient snapshots on top of Phase 10.1 without dispatching any WhatsApp messages or BullMQ jobs:

- **Reuses existing models**: `Contact`, `ContactGroup`, `ContactGroupMember`, `Campaign`, `CampaignRecipient`, `AuditLog`, and `withTenantContext` / `withTenantAndUserContext` (`app_user` + PostgreSQL RLS).
- **Separate exclusion table (`campaign_audience_exclusions`)**: Stores contacts excluded during materialization with explicit `CampaignExclusionReason` (`INVALID_PHONE`, `ARCHIVED_CONTACT`, `CONSENT_OPTED_OUT`, `CONSENT_UNKNOWN`) so excluded contacts never enter `campaign_recipients` while preserving accurate audit counts.
- **Consent separation**: `snapshotJson.consentStatusAtSnapshot` is recorded strictly for auditability. Phase 10.4 must revalidate live `Contact.consentStatus` and `ConsentRecord` immediately before dispatch.

## 2. Database Schema & Migration

Migration `20261204140000_phase10_2_audience_snapshots`:

- **Enums**:
  - `CampaignMaterializationStatus`: `NOT_STARTED`, `IN_PROGRESS`, `COMPLETED`, `FAILED`.
  - `CampaignExclusionReason`: `INVALID_PHONE`, `ARCHIVED_CONTACT`, `CONSENT_OPTED_OUT`, `CONSENT_UNKNOWN`.
- **`campaigns`**: Added `materialization_status`, `materialized_at`, `audience_summary_json`.
- **`campaign_recipients`**: Added `snapshot_version` (`INT DEFAULT 1`), `snapshot_json` (`JSONB DEFAULT '{}'`).
- **`campaign_audience_exclusions`**: Added table with `@@unique([campaignId, contactId])`, composite tenant FKs to `tenants`, `campaigns`, `contacts`, PostgreSQL RLS (`tenant_isolation_policy`), and `app_user` grants.

## 3. Versioned Snapshot Schema (`v1`)

Stored in `campaign_recipients.snapshot_json` (and `campaign_audience_exclusions.snapshot_json`):

```json
{
  "version": 1,
  "contactId": "uuid",
  "phoneE164": "+919840000001",
  "displayName": "Alice Original",
  "attributes": { "city": "Pune" },
  "sourceGroupIds": ["group-uuid-1", "group-uuid-2"],
  "consentStatusAtSnapshot": "OPTED_IN",
  "capturedAt": "2026-12-04T06:50:00.000Z"
}
```

Snapshots remain immutable even if the source `Contact` or `ContactGroupMember` records are edited or removed afterward.

## 4. APIs Implemented

- `POST /api/v1/campaigns/:campaignId/audience/preview` (`campaigns:read`, CSRF) — Dry-run counts (`selectedCount`, `deduplicatedCount`, `duplicateCount`, `eligibleCount`, `excludedCount`, `exclusionsByReason`, `batchCount`).
- `POST /api/v1/campaigns/:campaignId/audience/materialize` (`campaigns:write`, CSRF) — Bounded batch materialization (`batchSize` 10–500, default 100) for `DRAFT` campaigns.
- `GET /api/v1/campaigns/:campaignId/audience` (`campaigns:read`) — Materialization status, timestamp, and summary counts.
- `GET /api/v1/campaigns/:campaignId/recipients` (`campaigns:read`) — Includes `snapshotVersion` and `snapshot`.
- `GET /api/v1/campaigns/:campaignId/exclusions` (`campaigns:read`) — Cursor-paginated exclusions with `reason` filter.

## 5. Idempotency, Concurrency, Batching & Recovery

- **Lease-protected concurrency**: `materializeAudience` acquires a row lock (`SELECT ... FOR UPDATE`) in a short initial transaction, persists `materializationStatus = IN_PROGRESS`, `materializationOwnerId`, and `materializationLeaseExpiresAt`, and commits immediately. Concurrent requests while a lease is active fail fast with `409 Conflict`.
- **Durable bounded-batch transactions**: Each cursor-paginated batch (`take: batchSize`, ordered by `contact.id ASC`) executes in its own `withTenantAndUserContext` transaction, re-verifies ownership (`materializationOwnerId`), extends the lease, and atomically writes both `campaign_recipients` and `campaign_audience_exclusions`.
- **Crash recovery & consistency**: If a batch fails or a process crashes, committed earlier batches remain durable, `FAILED` + `materializationError` are recorded (or an abandoned `IN_PROGRESS` lease expires), and retries safely resume—skipping already-decided contacts in both tables without overwriting snapshots or creating contradictory rows. Final summary counts are computed from committed PostgreSQL `count` / `groupBy` state.
- **No silent overwrite**: Once `materializationStatus === 'COMPLETED'`, repeating the identical selection returns idempotently (`alreadyMaterialized: true`), while a different selection returns `409 Conflict`. Ordinary `PATCH` edits to `config` and `DELETE` are blocked (`409`) once materialization has started.

## 6. Audit Findings & Remediation (`20261204160000_phase10_2_audit_remediation`)

| Severity     | Finding                                                                                                                                                    | Remediation Applied                                                                                                                                                                                                                                                                                 |
| :----------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MEDIUM-2** | `classifyContactEligibility` checked only `Contact.consentStatus`, ignoring `ConsentRecord` history.                                                       | Added shared `resolveEffectiveMarketingConsent` matching Phase 7 `evaluateSuppression` (`whatsapp_marketing` / `all` ordered by `capturedAt DESC, createdAt DESC`, falling back to `Contact.consentStatus`). Used identically in `previewAudience` and `materializeAudience`.                       |
| **MEDIUM-3** | `CampaignRecipientDto` exposed live contact fields at top level alongside `snapshot`, and no cross-table mutual exclusion existed.                         | Replaced top-level `contactName`/`contactPhoneE164`/`contactConsentStatus` with `liveContact` (`CampaignRecipientLiveContactDto`) distinct from authoritative `snapshot`; added retry-time filtering across both tables and PostgreSQL `BEFORE INSERT` mutual-exclusion triggers.                   |
| **MEDIUM-1** | Single-transaction batching rolled back `IN_PROGRESS` and all batches on failure while holding a long row lock.                                            | Split materialization into lease acquisition, per-batch atomic transactions with lease renewal, and committed-state finalization (`COMPLETED` + `AuditLog`), with `FAILED` error recording and expired-lease takeover.                                                                              |
| **LOW-1**    | Snapshot immutability was enforced only at the application layer.                                                                                          | Added PostgreSQL `BEFORE UPDATE` triggers (`trg_prevent_campaign_recipient_snapshot_mutation`, `trg_prevent_campaign_exclusion_mutation`) blocking changes to `snapshot_json`, `snapshot_version`, `contact_id`, `campaign_id`, and `tenant_id` while permitting delivery status/timestamp updates. |
| **LOW-2**    | `format:check` flagged 6 unrelated pre-existing files.                                                                                                     | Formatted all Phase 10.2 modified/added files cleanly without touching unrelated files.                                                                                                                                                                                                             |
| **AUD-1**    | Concurrent `READ COMMITTED` raw inserts into `campaign_recipients` and `campaign_audience_exclusions` could race past trigger `EXISTS` checks.             | Migration `20261204170000_phase10_2_disjoint_advisory_lock` adds `pg_advisory_xact_lock(hashtextextended(tenant_id \|\| ':' \|\| campaign_id \|\| ':' \|\| contact_id, 0))` in identical order at the start of both `BEFORE INSERT` triggers.                                                       |
| **AUD-2**    | Prisma `cursor + skip: 1` (`OFFSET 1`) could skip the next contact if the cursor contact's group membership was deleted between batches.                   | Switched `previewAudience` and `materializeAudience` to strict keyset pagination (`id: { gt: cursorId }`, best-effort traversal under `READ COMMITTED`) with committed-state summary reconciliation.                                                                                                |
| **AUD-3**    | Missing tests for stale-owner rejection, crash after last batch before `COMPLETED`, and concurrent cross-table inserts.                                    | Added real PostgreSQL integration tests in `phase10-2.integration.test.ts` covering two-connection concurrent inserts (both orders), cursor-contact deletion, stale-owner rejection, and post-last-batch recovery.                                                                                  |
| **Consent**  | Unfiltered `take: 50` `consentRecords` queries could be crowded out by >50 transactional records, and equal timestamps lacked a deterministic tie-breaker. | Added shared `resolveEffectiveMarketingConsent`, `resolveEffectiveTransactionalConsent`, and `CONSENT_RECORD_ORDER_BY` (`capturedAt DESC, createdAt DESC, id DESC`) in `@whatsapp-saas/shared-utils` with purpose-filtered queries across `campaigns`, `contacts`, `messages`, and `worker`.        |

## 7. Known Limitations

- Campaign dispatch, BullMQ scheduling, live consent revalidation at send time, and Angular Campaign UI are deferred to Phase 10.3+.
- `npm run format:check` continues to report 6 pre-existing unrelated files (`apps/api/src/config/env.ts`, `apps/worker/src/config/env.ts`, `apps/web/src/app/features/meta-setup/*`, `docs/phase-reports/PHASE-09-IMPLEMENTATION.md`, `docs/phase-reports/PHASE-10.1-IMPLEMENTATION.md`).
