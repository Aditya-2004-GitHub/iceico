# Phase 2 Checkpoint Report: PostgreSQL Database Architecture & Prisma ORM

- **Date**: 2026-11-28
- **Status**: **PASS** (Local Prisma validation, client generation, initial migration, 28-table schema, idempotent seed, all DB integration tests, API/worker/web tests, all builds, API readiness, and worker startup/shutdown verified; GitHub Actions remote CI run on the new Phase 2 commit is **NOT TESTED** until pushed).

---

## 1. Prisma ORM & Adapter Configuration

- **Prisma CLI / Client / Adapter**: `prisma@7.10.1`, `@prisma/client@7.10.1`, `@prisma/adapter-pg@7.10.1`, `pg@8.23.1`.
- **Configuration**: [prisma.config.ts](../../prisma.config.ts) (`defineConfig` with `schema`, `migrations.path`, `migrations.seed`, `datasource.url`).
- **Shared Database Package**: `@whatsapp-saas/database` ([packages/database/src/index.ts](../../packages/database/src/index.ts)) provides `DatabaseService`, `getSharedDatabaseService`, `checkPostgresReadiness`, and generated Prisma Client types (`packages/database/src/generated/prisma`) for both `apps/api` and `apps/worker`.

---

## 2. Implemented Models & Schema Summary (28 Tables)

1. **Identity, Tenancy & RBAC (6)**: `tenants`, `users`, `tenant_memberships`, `roles`, `permissions`, `role_permissions`
2. **Plans, Billing & Usage (3)**: `plans`, `subscriptions`, `usage_records`
3. **Meta WhatsApp Assets (3)**: `whatsapp_business_accounts`, `phone_numbers`, `message_templates`
4. **Contacts & Consent (4)**: `contacts`, `contact_groups`, `contact_group_members`, `consent_records`
5. **Conversations, Messaging & Campaigns (5)**: `conversations`, `messages`, `message_events`, `campaigns`, `campaign_recipients`
6. **Webhooks, Developer API, Reliability & Audit (7)**: `webhook_endpoints`, `webhook_deliveries`, `webhook_events`, `api_keys`, `audit_logs`, `idempotency_keys`, `outbox_events`

---

## 3. Tenant Isolation, Constraints & RLS Status

- **Composite Tenant Foreign Keys**: Child tables (`phone_numbers`, `message_templates`, `contact_group_members`, `consent_records`, `conversations`, `messages`, `message_events`, `campaigns`, `campaign_recipients`, `webhook_deliveries`) reference composite unique keys `(tenant_id, id)` on parent tables, physically rejecting cross-tenant links at the PostgreSQL layer.
- **Custom SQL Migration Constraints** (`prisma/migrations/20261128124009_init_core_schema/migration.sql`):
  - `users_email_lower_key`: Case-insensitive unique index on `LOWER("email")`.
  - Check constraints: `plans_price_cents_non_negative`, `usage_records_quantity_non_negative`, `webhook_deliveries_attempts_non_negative`, `subscriptions_period_valid`.
- **PostgreSQL RLS Status**: **Not enabled in Phase 2** (documented in [MULTI_TENANCY.md](../MULTI_TENANCY.md) & `ADR-008`). Deferred to Phase 3 when authentication/session context (`SET LOCAL app.current_tenant_id`) and a non-owner `app_user` DB role are provisioned.

---

## 4. Migration, Seed & Verification Results

- **Migration**: `20261128124009_init_core_schema` applied cleanly via `prisma migrate deploy`; `prisma migrate status` reports `Database schema is up to date!`.
- **Seed (`npm run db:seed`)**: Idempotently seeds 2 plans, 6 permissions, 2 system roles, 1 dev platform admin (`platform-admin@dev.local`), 2 isolated dev tenants (`acme-corp`, `globex-retail`), 2 tenant owners, memberships, and 2 contacts.
- **Database Integration Tests (`npm run test:db`)**: **PASS** (4/4 tests in `packages/database/src/__tests__/database.integration.test.ts` verifying connectivity, all 28 tables, uniqueness/case-insensitive email, cross-tenant composite FK rejection, cascade deletes, and seed idempotency).
- **Existing Tests (`npm run test`)**: **PASS** (`api`: 7/7, `worker`: 2/2, `web`: 3/3).
- **Quality & Builds**: `format:check`, `lint`, `typecheck`, and `build` (`packages/*`, `api`, `worker`, `web`) all **PASS**.
- **Live API & Worker**: `/api/v1/health` (`200`), `/api/v1/ready` (`200`, `postgres: up`, `redis: up`), and worker Redis + `DatabaseService` connect/disconnect verified.
- **Git / Secrets Check**: `.env` remains ignored by Git; no secrets committed.

---

## 5. CI Build-Order Fix (Run `46370014698` / Commit `a00409c`)

- **Root Cause**: In [.github/workflows/ci.yml](../../.github/workflows/ci.yml), `npm run db:seed` executed before `npm run build:packages`. Because `prisma/seed.ts` imports `@whatsapp-saas/database` (whose `exports["."].default` resolves to `./dist/index.js`), the runner failed with `Cannot find module '.../node_modules/@whatsapp-saas/database/dist/index.js'`.
- **Correction**: Moved `npm run build:packages` immediately after `npm run db:validate` + `npm run db:generate` and before `npm run db:migrate:deploy` + `npm run db:seed`.
- **Local Verification**: Confirmed `npm run db:validate`, `npm run db:generate`, `npm run build:packages` (producing `packages/database/dist/index.js`), `npm run db:migrate:deploy`, `npm run db:seed`, `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm run test:db`, `npm run test`, and `npm run build` all pass cleanly.
- **Remaining Limitation**: Remote GitHub Actions re-execution will occur once the updated `.github/workflows/ci.yml` and `docs/phase-reports/PHASE-02.md` are committed and pushed to `main`.
