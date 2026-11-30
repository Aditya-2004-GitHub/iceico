# Phase 3 Privileged DB Security & Concurrency Integrity Report

- **Date**: 2026-11-30
- **Overall Status**: **PASS** (Dedicated least-privilege PostgreSQL roles replacing `app.current_scope` GUC, hardened `audit_logs` actor/tenant policies, `FOR SHARE` concurrency-safe role integrity triggers, mandatory `DatabaseService` in `createRequireTenantMiddleware`, and full test/build/Docker/API verification complete).

---

## 1. Files Changed

- **New Migrations**:
  - [20261130110000_privileged_roles_and_concurrency_rls/migration.sql](../../prisma/migrations/20261130110000_privileged_roles_and_concurrency_rls/migration.sql)
  - [20261130113000_trigger_security_definer/migration.sql](../../prisma/migrations/20261130113000_trigger_security_definer/migration.sql) (sets `SECURITY DEFINER` + fixed `search_path = public, pg_temp` on role-integrity triggers so `FOR SHARE` on global system roles works for `app_user`)
- **Database & Provisioning**: [packages/database/src/index.ts](../../packages/database/src/index.ts), [infrastructure/scripts/provision-app-user.mjs](../../infrastructure/scripts/provision-app-user.mjs), `.env.example`, `.github/workflows/ci.yml`
- **API**: `apps/api/src/config/env.ts`, `apps/api/src/common/middleware/tenant.middleware.ts`, `apps/api/src/modules/auth/auth.repository.ts`, `apps/api/src/modules/auth/auth.routes.ts`, `apps/api/src/routes/v1.routes.ts`, `apps/api/src/app.ts`, `apps/api/src/server.ts`
- **Tests**: [rls.integration.test.ts](../../packages/database/src/__tests__/rls.integration.test.ts), [auth-tenancy-rbac.integration.test.ts](../../apps/api/src/__tests__/auth-tenancy-rbac.integration.test.ts)
- **Docs**: `docs/MULTI_TENANCY.md`, `docs/SECURITY_GUIDELINES.md`, `docs/DATABASE_DESIGN.md`, `docs/DECISION_LOG.md`, `docs/phase-reports/PHASE-03-PRIVILEGED-DB-SECURITY.md`

---

## 2. Database Roles, Privileges & Privileged Authorization Design

Removed `app.current_scope` GUC entirely. RLS policies now check PostgreSQL's unforgeable `CURRENT_USER`:

- **`app_user`** (`APP_DATABASE_URL`): `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`, owns 0 tables, not a member of any privileged role.
- **`auth_system_user`** (`AUTH_DATABASE_URL`): `INSERT` on `audit_logs` only (`tenant_id IS NULL` global auth audits; cannot `SELECT` any `audit_logs` or tenant tables).
- **`webhook_ingest_user`** (`INGEST_DATABASE_URL`): `SELECT, INSERT, UPDATE` on `webhook_events` + `SELECT` on `phone_numbers`, `whatsapp_business_accounts`.
- **`platform_admin_user`** (`PLATFORM_ADMIN_DATABASE_URL`): Platform administration (with `UPDATE, DELETE` revoked on `audit_logs`).

---

## 3. Audit-Log Security & Role Concurrency Strategy

- **`audit_logs` RLS**: `app_user` can `INSERT` only when `tenant_id = current_tenant_id` AND `actor_user_id IS NOT NULL` AND `actor_user_id = current_user_id` (no cross-tenant, platform-level, or impersonated audit writes). Global auth audits use `auth_system_user`. `UPDATE`/`DELETE` are revoked from all runtime roles.
- **Role Concurrency**: `enforce_membership_role_tenant()` executes `SELECT tenant_id, is_system FROM roles WHERE id = NEW.role_id FOR SHARE`, serializing concurrent membership insertions against `UPDATE roles` (`prevent_role_tenant_reassignment_violation()`).
- **Middleware**: `createRequireTenantMiddleware(db)` now requires `DatabaseService` (no unscoped global Prisma fallback). `isPlatformAdmin` is always resolved from the DB `User` record.

---

## 4. Verification Results

- `npx prisma format` / `db:validate` / `db:generate` / `db:migrate:deploy` / `db:provision-app-user`: **PASS**
- `npm run test:db`: **PASS** (`8/8` tests — role restrictions, 0 owned tables, `SET ROLE` & `app.current_scope` forgery blocked, multi-table RLS, rollback/pool/concurrent isolation, concurrent role reassignment `FOR SHARE` test, `audit_logs` cross-tenant/platform/impersonation rejection, `auth_system_user`, `webhook_ingest_user`, `platform_admin_user`)
- `npm run test:api`: **PASS** (`11/11` tests)
- `npm run test:worker`: **PASS** (`2/2`)
- `npm run test:web`: **PASS** (`3/3`)
- `npm run format:check`, `npm run lint`, `npm run typecheck`, `npm run build`: **PASS**
- **Docker & Live API**: `whatsapp-saas-postgres` (`5433`) & `whatsapp-saas-redis` (`6379`) `Up (healthy)`; `GET /api/v1/health` -> `200`, `GET /api/v1/ready` -> `200`.

---

## 5. Remaining Limitations & CI Status

- Remote GitHub Actions CI run will execute after user commits and pushes.
- `DevMailAdapter` remains in place until a real email provider is configured.
