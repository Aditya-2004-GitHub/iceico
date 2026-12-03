# Database Design Plan

## 1. PostgreSQL & Prisma Standards

- **Source of Truth**: PostgreSQL is the authoritative system of record; Redis is never used as sole storage for durable business data.
- **Primary Keys**: UUID (`uuidv7` where standardized for index locality; otherwise `uuidv4`).
- **Naming & Timestamps**: `snake_case` SQL identifiers; `timestamptz` stored in UTC; `created_at` and `updated_at` on mutable tables; `deleted_at` only where soft deletion is explicitly justified.
- **Migrations**: Managed via **Prisma ORM `7.10.1`** (`prisma.config.ts` + `@prisma/adapter-pg` + `pg`) with SQL migrations committed to Git (`prisma/migrations/`). `prisma db push` is strictly forbidden in staging/production.
- **Monetary Values**: Stored as integer minor units (`plans.price_cents Int`), never floating-point numbers.
- **Custom SQL Constraints (Phase 2)**:
  - `users_email_lower_key`: Case-insensitive unique index on `LOWER("email")` in `users`.
  - Check constraints: `plans_price_cents_non_negative`, `usage_records_quantity_non_negative`, `webhook_deliveries_attempts_non_negative`, `subscriptions_period_valid`.
- **Composite Cross-Tenant Foreign Keys**: Tenant-owned child tables (`phone_numbers`, `message_templates`, `contact_group_members`, `consent_records`, `conversations`, `messages`, `message_events`, `campaigns`, `campaign_recipients`, `webhook_deliveries`) reference composite unique keys `(tenant_id, id)` on parent tables so PostgreSQL physically rejects cross-tenant links.
- **Transactions & Outbox**: Multi-table state changes and job triggers use database transactions combined with `outbox_events`.

---

## 2. Core Entities (28 Planned Tables)

### 2.1 Identity, Tenancy & RBAC

| Table                | Key Columns                                                                                            | Purpose & Constraints                   |
| -------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| `tenants`            | `id`, `name`, `slug` (unique), `status`, `plan_id`, `timezone`                                         | Customer workspace                      |
| `users`              | `id`, `email` (citext/case-insensitive unique), `password_hash`, `name`, `status`, `email_verified_at` | Global login identity                   |
| `tenant_memberships` | `id`, `tenant_id`, `user_id`, `role_id`, `status`                                                      | Unique `(tenant_id, user_id)`           |
| `roles`              | `id`, `tenant_id` (nullable), `name`, `is_system`                                                      | System roles + tenant-custom roles      |
| `permissions`        | `id`, `key` (unique), `description`                                                                    | Granular permission catalogue           |
| `role_permissions`   | `role_id`, `permission_id`                                                                             | Composite PK `(role_id, permission_id)` |

### 2.2 Plans & Billing

| Table           | Key Columns                                                                      | Purpose & Constraints                |
| --------------- | -------------------------------------------------------------------------------- | ------------------------------------ |
| `plans`         | `id`, `code` (unique), `name`, `limits_json`, `active`                           | SaaS subscription tiers              |
| `subscriptions` | `id`, `tenant_id`, `plan_id`, `provider`, `status`, `period_start`, `period_end` | Active/historical tenant billing     |
| `usage_records` | `id`, `tenant_id`, `metric`, `quantity`, `period_start`, `source_ref`            | Metered usage for limits & analytics |

### 2.3 Meta WhatsApp Assets

| Table                        | Key Columns                                                                                                       | Purpose & Constraints                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `whatsapp_business_accounts` | `id`, `tenant_id`, `meta_waba_id`, `display_name`, `status`, `credential_ref`                                     | Connected WABA metadata (encrypted token ref) |
| `phone_numbers`              | `id`, `tenant_id`, `waba_id`, `meta_phone_number_id` (unique), `display_phone_number`, `quality_rating`, `status` | Phone numbers under a WABA                    |
| `message_templates`          | `id`, `tenant_id`, `waba_id`, `meta_template_id`, `name`, `language`, `category`, `status`, `components_json`     | Synced/submitted Meta templates               |

### 2.4 Contacts & Consent

| Table                   | Key Columns                                                                                   | Purpose & Constraints                 |
| ----------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------- |
| `contacts`              | `id`, `tenant_id`, `phone_e164`, `name`, `attributes_json`, `consent_status`                  | Unique `(tenant_id, phone_e164)`      |
| `contact_groups`        | `id`, `tenant_id`, `name`, `description`                                                      | Tenant contact segments               |
| `contact_group_members` | `group_id`, `contact_id`                                                                      | Composite PK `(group_id, contact_id)` |
| `consent_records`       | `id`, `tenant_id`, `contact_id`, `purpose`, `status`, `source`, `captured_at`, `evidence_ref` | Immutable opt-in/opt-out audit ledger |

### 2.5 Conversations, Messaging & Campaigns

| Table                 | Key Columns                                                                                                                        | Purpose & Constraints               |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `conversations`       | `id`, `tenant_id`, `phone_number_id`, `contact_id`, `status`, `assigned_user_id`, `last_message_at`                                | Shared inbox thread                 |
| `messages`            | `id`, `tenant_id`, `conversation_id`, `direction`, `type`, `status`, `meta_message_id` (partial unique), `payload_json`, `sent_at` | Inbound & outbound message records  |
| `message_events`      | `id`, `tenant_id`, `message_id`, `event_type`, `provider_event_id`, `payload_json`, `occurred_at`                                  | Sent/delivered/read/failed timeline |
| `campaigns`           | `id`, `tenant_id`, `name`, `template_id`, `status`, `scheduled_at`, `created_by`                                                   | Bulk campaign definition            |
| `campaign_recipients` | `id`, `tenant_id`, `campaign_id`, `contact_id`, `status`, `message_id`, `error_code`                                               | Per-recipient dispatch & status     |

### 2.6 Webhooks, Developer API, Reliability & Audit

| Table                | Key Columns                                                                                                    | Purpose & Constraints                |
| -------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `webhook_endpoints`  | `id`, `tenant_id`, `url`, `secret_ref`, `events`, `active`                                                     | Customer outbound webhook config     |
| `webhook_deliveries` | `id`, `tenant_id`, `endpoint_id`, `event_id`, `status`, `attempts`, `next_attempt_at`                          | Outbound delivery & retry state      |
| `webhook_events`     | `id`, `tenant_id` (nullable), `provider`, `event_key`, `payload_json`, `received_at`, `processed_at`           | Inbound provider event deduplication |
| `api_keys`           | `id`, `tenant_id`, `name`, `key_prefix`, `key_hash` (unique), `scopes`, `last_used_at`, `revoked_at`           | Hashed developer API keys            |
| `audit_logs`         | `id`, `tenant_id` (nullable), `actor_user_id`, `action`, `resource_type`, `resource_id`, `ip`, `metadata_json` | Security & admin audit trail         |
| `idempotency_keys`   | `id`, `tenant_id`, `key`, `request_hash`, `response_ref`, `expires_at`                                         | Unique `(tenant_id, key)`            |
| `outbox_events`      | `id`, `tenant_id`, `event_type`, `aggregate_id`, `payload_json`, `published_at`                                | Reliable DB-to-BullMQ dispatch       |

---

## 3. Core Relationship Summary

- `tenants` 1──N `tenant_memberships` N──1 `users`
- `roles` N──N `permissions` (via `role_permissions`)
- `tenants` 1──N `whatsapp_business_accounts` 1──N `phone_numbers`
- `tenants` 1──N `contacts` 1──N `consent_records`
- `tenants` 1──N `conversations` 1──N `messages` 1──N `message_events`
- `tenants` 1──N `campaigns` 1──N `campaign_recipients`
- `tenants` 1──N `webhook_endpoints` 1──N `webhook_deliveries`
- `tenants` 1──N `subscriptions` / `api_keys` / `usage_records` / `audit_logs` / `idempotency_keys` / `outbox_events`

---

## 4. Indexing & Data Lifecycle

- **Hot-Path Indexes**:
  - `messages(tenant_id, created_at DESC)` and `messages(conversation_id, created_at ASC)`
  - `conversations(tenant_id, status, last_message_at DESC)`
  - `contacts(tenant_id, created_at DESC)`
  - `campaigns(tenant_id, status, scheduled_at)` and `campaign_recipients(tenant_id, campaign_id, status)`
  - `webhook_events(provider, event_key)` and `webhook_deliveries(status, next_attempt_at)`
- **Lifecycle & Privacy**: Media binaries live in private S3 storage (only object keys/metadata in PostgreSQL). Retention windows for message bodies, webhook payloads, and exports will be configurable per plan and legal policy.

### 2.7 Authentication & Sessions (Phase 3 — 2 tables, 30 total)

| Table         | Key Columns                                                                                                                                               | Purpose & Constraints                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `sessions`    | `id`, `user_id`, `active_tenant_id`, `family_id`, `refresh_token_hash` (unique), `replaced_by_session_id`, `last_activity_at`, `expires_at`, `revoked_at` | Rotating refresh sessions & token reuse detection |
| `auth_tokens` | `id`, `user_id`, `type` (`EMAIL_VERIFICATION` \| `PASSWORD_RESET`), `token_hash` (unique), `expires_at`, `used_at`                                        | Single-use hashed verification/reset tokens       |

- **Row-Level Security (Phase 3)**: `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` enforced on all **20** strictly tenant-owned tables plus **4** hybrid/ingestion tables (`roles`, `role_permissions`, `audit_logs`, `webhook_events`) = **24 RLS-protected tables**.

---

## 5. Privileged Role Separation, Triggers & Concurrency (`20261130110000_privileged_roles_and_concurrency_rls`)

- **Dedicated Least-Privilege Roles**: `app_user` (tenant runtime), `auth_system_user` (global auth audit `INSERT` only), `webhook_ingest_user` (`webhook_events` + asset lookup), `platform_admin_user` (platform administration). RLS policies check PostgreSQL's unforgeable `CURRENT_USER` rather than a custom GUC.
- **Cross-Tenant Role Concurrency Strategy**: `enforce_membership_role_tenant()` acquires a `FOR SHARE` row lock on `roles` (`SELECT ... FROM roles WHERE id = NEW.role_id FOR SHARE`), serializing concurrent membership insertions against `UPDATE roles` (`prevent_role_tenant_reassignment_violation()`).
- **Least-Privilege Grants**: `audit_logs` is append-only (`UPDATE`/`DELETE` revoked from all runtime roles); `plans` and `permissions` are read-only for `app_user`.

### 2.7 Authentication & Sessions (Phase 3 — 2 tables, 30 total)

| Table         | Key Columns                                                                                                                                               | Purpose & Constraints                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `sessions`    | `id`, `user_id`, `active_tenant_id`, `family_id`, `refresh_token_hash` (unique), `replaced_by_session_id`, `last_activity_at`, `expires_at`, `revoked_at` | Rotating refresh sessions & token reuse detection |
| `auth_tokens` | `id`, `user_id`, `type` (`EMAIL_VERIFICATION` \| `PASSWORD_RESET`), `token_hash` (unique), `expires_at`, `used_at`                                        | Single-use hashed verification/reset tokens       |

- **Row-Level Security (Phase 3)**: `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` enforced on all **20** strictly tenant-owned tables plus **4** hybrid/ingestion tables (`roles`, `role_permissions`, `audit_logs`, `webhook_events`) = **24 RLS-protected tables**.

---

## 5. Privileged Role Separation, Triggers & Concurrency (`20261130110000_privileged_roles_and_concurrency_rls`)

- **Dedicated Least-Privilege Roles**: `app_user` (tenant runtime), `auth_system_user` (global auth audit `INSERT` only), `webhook_ingest_user` (`webhook_events` + asset lookup), `platform_admin_user` (platform administration). RLS policies check PostgreSQL's unforgeable `CURRENT_USER` rather than a custom GUC.
- **Cross-Tenant Role Concurrency Strategy**: `enforce_membership_role_tenant()` acquires a `FOR SHARE` row lock on `roles` (`SELECT ... FROM roles WHERE id = NEW.role_id FOR SHARE`), serializing concurrent membership insertions against `UPDATE roles` (`prevent_role_tenant_reassignment_violation()`).
- **Least-Privilege Grants**: `audit_logs` is append-only (`UPDATE`/`DELETE` revoked from all runtime roles); `plans` and `permissions` are read-only for `app_user`.

---

## 5. Complete RLS, Trigger & Least-Privilege Grants (`20261130101000_complete_rls_and_rbac_integrity`)

- **Cross-Tenant Role Integrity**: PostgreSQL triggers `trg_enforce_membership_role_tenant` and `trg_prevent_role_tenant_reassignment` enforce that `tenant_memberships.role_id` can only reference a role belonging to the same `tenant_id` or a global `is_system = true` role (`tenant_id IS NULL`).
- **RLS Coverage**: `ENABLE + FORCE ROW LEVEL SECURITY` now covers **24 tables** (all 19 business tables + `tenant_memberships`, `roles`, `role_permissions`, `audit_logs`, and `webhook_events`).
- **Least-Privilege Grants**: `app_user` has `UPDATE`/`DELETE` revoked on `audit_logs`, `INSERT`/`UPDATE`/`DELETE` revoked on `plans` and `permissions`, and `DELETE` revoked on `webhook_events`.

---

## 6. Phase 4 `platform_admin_user` Verification & Owner Concurrency

- **`platform_admin_user` Role Attributes**: Verified via PostgreSQL `pg_roles` (`rolsuper = false`, `rolbypassrls = false`, `rolcreatedb = false`, `rolcreaterole = false`, `rolcanlogin = true`) and `pg_tables` (`0` owned tables).
- **Verified Table Grants**: `SELECT, INSERT, UPDATE, DELETE` on `public` tables (`audit_logs` restricted to `SELECT, INSERT` only; `UPDATE`/`DELETE` revoked).
- **RLS Scope**: `CURRENT_USER = 'platform_admin_user'` is permitted in RLS policies on `tenant_memberships`, `roles`, `role_permissions`, `audit_logs`, and `webhook_events`. The 19 tenant business tables (including `subscriptions` and `usage_records`) remain gated strictly by `app.current_tenant_id`, requiring `platformAdminDb.withTenantContext(tenantId, ...)` for transaction-local reads.
- **Tenant Owner Concurrency Locking**: `PlatformAdminRepository` serializes tenant status and membership mutations per tenant using `SELECT id FROM "tenants" WHERE id = $1::uuid FOR UPDATE` inside `$transaction`.

---

## 7. Phase 6 Durable Webhook Ingestion (`20261202100000_durable_webhook_ingestion`)

- **`WebhookEvent` Extensions**: Added `WebhookEventStatus` enum (`PENDING | PROCESSING | PROCESSED | FAILED | QUARANTINED | DEAD_LETTER`) and columns `meta_waba_id`, `meta_phone_number_id`, `event_type`, `event_timestamp`, `status`, `attempt_count`, `last_error`, `dispatched_at`, plus index `(status, dispatched_at, received_at)`.
- **Scoped RLS Updates**:
  - `whatsapp_business_accounts` and `phone_numbers`: `SELECT` allows `tenant_id = current_tenant_id OR CURRENT_USER = 'webhook_ingest_user'` so ingestion can resolve `meta_phone_number_id` -> `meta_waba_id` -> `tenant_id`; `INSERT`/`UPDATE`/`DELETE` remain strictly `tenant_id = current_tenant_id`.
  - `webhook_events`: `UPDATE` allows `(CURRENT_USER = 'app_user' AND tenant_id = current_tenant_id)` so the tenant-scoped worker can claim and finalize its own tenant's events.

## Phase 7 Additions: Contacts, Consent, Groups & Templates

Migration `20261202140000_phase7_contacts_consent_groups_templates` extends:

- `contacts`: `email`, `source`, `last_consent_at`, `last_consent_source`, plus indexes `(tenant_id, deleted_at, created_at DESC)` and `(tenant_id, consent_status)`.
- `contact_groups`: `archived_at`, plus index `(tenant_id, archived_at)`.
- `message_templates`: `provider_metadata_json`, `last_synced_at`, plus index `(tenant_id, waba_id, language, category)`.
- `consent_records`: `REVOKE UPDATE ON TABLE "consent_records" FROM app_user` enforces append-only historical consent records.

## Phase 8 Additions: Core Messaging Engine

Migration `20261203100000_phase8_core_messaging_engine` extends:

- `MessageStatus`: added `PROCESSING` and `CANCELLED`.
- `messages`: added `waba_id`, `phone_number_id`, `contact_id`, `purpose`, `template_id`, `template_name`, `template_language`, `idempotency_key`, `failure_code`, `failure_message`, `attempt_count`, `processing_started_at`, `dispatched_at`, `delivered_at`, `read_at`, `failed_at`, `cancelled_at`, composite FKs `(tenant_id, waba_id)`, `(tenant_id, phone_number_id)`, `(tenant_id, contact_id)`, `(tenant_id, template_id)`, and unique `(tenant_id, idempotency_key)`.
- `message_events`: added `previous_status`, `source`, `provider_timestamp`, `created_at`, unique `(tenant_id, provider_event_id)`, and `REVOKE UPDATE, DELETE ON TABLE "message_events" FROM app_user`.

## Phase 9 Additions: Shared Inbox & Realtime

Migration `20261203160000_phase9_shared_inbox_realtime` extends `conversations` with:

- `unread_count` (`INTEGER NOT NULL DEFAULT 0`), `last_message_preview` (`VARCHAR(240)`), and `closed_at` (`TIMESTAMPTZ(6)`).
- Composite indexes `(tenant_id, assigned_user_id, status, last_message_at DESC)` and `(tenant_id, unread_count)` for fast inbox filtering.
- Reuses existing `outbox_events` (RLS-protected) for transactional post-commit realtime event publication.
