# Phase 4 Verification & Least-Privilege Security Audit Report

**Status:** PASS (Phase 4 Complete — Awaiting User Approval)  
**Date:** 2026-12-01  
**Scope:** Phase 4 only — Platform Admin backend (`/api/v1/platform-admin`), least-privilege `platform_admin_user` DB grants, per-tenant `FOR UPDATE` owner concurrency locking, privilege & RLS verification, CSRF/cookie/CORS verification, fail-closed startup & shutdown, Angular Platform Admin dashboard, and documentation.

---

## 1. Inspected Files & SQL Migrations

- **Prisma Schema & Migrations**:
  - `prisma/schema.prisma`
  - `prisma/migrations/20261130072810_enable_rls_and_app_user/migration.sql`
  - `prisma/migrations/20261130101000_complete_rls_and_rbac_integrity/migration.sql`
  - `prisma/migrations/20261130110000_privileged_roles_and_concurrency_rls/migration.sql`
  - `prisma/migrations/20261130113000_trigger_security_definer/migration.sql`
  - `prisma/migrations/20261201120000_platform_admin_least_privilege/migration.sql` (table-level least-privilege migration)
  - `prisma/migrations/20261201130000_platform_admin_column_grants/migration.sql` (**column-level least-privilege migration**)
  - `infrastructure/scripts/provision-app-user.mjs`
- **Backend, Database & Frontend**:
  - `packages/database/src/index.ts`, `packages/database/src/__tests__/rls.integration.test.ts`
  - `apps/api/src/config/env.ts`, `apps/api/src/server.ts`, `apps/api/src/app.ts`, `apps/api/src/routes/v1.routes.ts`
  - `apps/api/src/common/middleware/{auth,csrf,rbac,validate}.middleware.ts`, `apps/api/src/modules/auth/{auth.controller,auth.crypto}.ts`
  - `apps/api/src/modules/platform-admin/*`, `apps/api/src/__tests__/platform-admin.{test,integration.test}.ts`
  - `apps/web/src/app/app.{config,routes}.ts`, `apps/web/src/app/core/interceptors/credentials-csrf.interceptor.ts`, `apps/web/src/app/core/guards/platform-admin.guard.ts`, `apps/web/src/app/platform-admin/*`

---

## 2. Phase 4 `platform_admin_user` Least-Privilege Matrix

Applied via `20261201120000_platform_admin_least_privilege` + `20261201130000_platform_admin_column_grants`:

```sql
-- Table-level grants (verified in information_schema.role_table_grants)
GRANT SELECT ON TABLE "plans", "roles", "subscriptions", "usage_records" TO platform_admin_user;
GRANT SELECT, DELETE ON TABLE "tenant_memberships" TO platform_admin_user;
GRANT SELECT, INSERT ON TABLE "audit_logs" TO platform_admin_user;

-- Column-level grants (verified in information_schema.column_privileges)
GRANT SELECT (id, email, name, status, is_platform_admin) ON TABLE "users" TO platform_admin_user;
GRANT SELECT (id, name, slug, status, plan_id, timezone, created_at, updated_at, deleted_at) ON TABLE "tenants" TO platform_admin_user;
GRANT UPDATE (status, updated_at) ON TABLE "tenants" TO platform_admin_user;
GRANT UPDATE (status, updated_at) ON TABLE "tenant_memberships" TO platform_admin_user;
```

| Database Table                                                                                                                                                                                                                                                                                                                                                                    | RLS Enabled & Forced          | Phase 4 Operations Required                                                           | Previous Privileges              | Enforced Minimum Privileges                                                                                             | Justification                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `tenants`                                                                                                                                                                                                                                                                                                                                                                         | No (`false`/`false`)          | List/count/inspect, `SELECT ... FOR UPDATE`, status update (`@updatedAt`)             | `SELECT, INSERT, UPDATE, DELETE` | `SELECT (id, name, slug, status, plan_id, timezone, created_at, updated_at, deleted_at)`, `UPDATE (status, updated_at)` | Excludes `settings_json` from `SELECT`; restricts `UPDATE` to status transitions                   |
| `users`                                                                                                                                                                                                                                                                                                                                                                           | No (`false`/`false`)          | Count non-deleted users, safe member user fields                                      | `SELECT, INSERT, UPDATE, DELETE` | `SELECT (id, email, name, status, is_platform_admin)`                                                                   | Excludes `password_hash`, `email_verified_at`, `created_at`, `updated_at`, `deleted_at`; read-only |
| `plans`                                                                                                                                                                                                                                                                                                                                                                           | No (`false`/`false`)          | Read plan metadata (`id`, `code`, `name`, `priceCents`, `currency`)                   | `SELECT, INSERT, UPDATE, DELETE` | `SELECT`                                                                                                                | Tenant & subscription summary display                                                              |
| `roles`                                                                                                                                                                                                                                                                                                                                                                           | Yes (`true`/`true`)           | Read role names/flags (`Tenant Owner` owner-protection count & membership role label) | `SELECT, INSERT, UPDATE, DELETE` | `SELECT`                                                                                                                | Read-only RBAC inspection                                                                          |
| `tenant_memberships`                                                                                                                                                                                                                                                                                                                                                              | Yes (`true`/`true`)           | List/count memberships, suspend/reactivate (`@updatedAt`), remove                     | `SELECT, INSERT, UPDATE, DELETE` | `SELECT`, `UPDATE (status, updated_at)`, `DELETE`                                                                       | Restricts `UPDATE` to status transitions while preserving `DELETE`                                 |
| `subscriptions`                                                                                                                                                                                                                                                                                                                                                                   | Yes (`true`/`true`)           | Read latest subscription summary via `withTenantContext(tenantId)`                    | `SELECT, INSERT, UPDATE, DELETE` | `SELECT`                                                                                                                | Safe billing summary inside tenant RLS                                                             |
| `usage_records`                                                                                                                                                                                                                                                                                                                                                                   | Yes (`true`/`true`)           | Read recent usage summary via `withTenantContext(tenantId)`                           | `SELECT, INSERT, UPDATE, DELETE` | `SELECT`                                                                                                                | Safe usage summary inside tenant RLS                                                               |
| `audit_logs`                                                                                                                                                                                                                                                                                                                                                                      | Yes (`true`/`true`)           | Append admin audit events (`INSERT`), verify audit logs (`SELECT`)                    | `SELECT, INSERT`                 | `SELECT, INSERT`                                                                                                        | Append-only (`UPDATE`/`DELETE` revoked)                                                            |
| `auth_tokens`                                                                                                                                                                                                                                                                                                                                                                     | No (`false`/`false`)          | None                                                                                  | `SELECT, INSERT, UPDATE, DELETE` | **NONE**                                                                                                                | Protects email/password reset token hashes                                                         |
| `sessions`                                                                                                                                                                                                                                                                                                                                                                        | No (`false`/`false`)          | None                                                                                  | `SELECT, INSERT, UPDATE, DELETE` | **NONE**                                                                                                                | Protects refresh token hashes & user sessions                                                      |
| `_prisma_migrations`, `permissions`, `role_permissions`                                                                                                                                                                                                                                                                                                                           | No / Yes (`role_permissions`) | None                                                                                  | `SELECT, INSERT, UPDATE, DELETE` | **NONE**                                                                                                                | Unused by Phase 4                                                                                  |
| Remaining 18 tenant/hybrid tables (`api_keys`, `whatsapp_business_accounts`, `phone_numbers`, `message_templates`, `contacts`, `contact_groups`, `contact_group_members`, `consent_records`, `conversations`, `messages`, `message_events`, `campaigns`, `campaign_recipients`, `webhook_endpoints`, `webhook_deliveries`, `webhook_events`, `idempotency_keys`, `outbox_events`) | Yes (`true`/`true`)           | None                                                                                  | `SELECT, INSERT, UPDATE, DELETE` | **NONE**                                                                                                                | Zero Phase 4 access to tenant messaging/credential/webhook tables                                  |

- **Sequences & Default Privileges**: `platform_admin_user` has `0` sequence privileges (`information_schema.role_usage_grants`) and `0` default ACL entries (`pg_default_acl`), so future tables/sequences cannot silently inherit privileges.
- **Role Attributes & Ownership**: `rolsuper = false`, `rolbypassrls = false`, `rolcreatedb = false`, `rolcreaterole = false`, `rolcanlogin = true`; `0` owned tables; `0` role memberships (`pg_auth_members`).

---

## 3. Positive & Negative PostgreSQL Verification

- **Positive Verification**:
  - Exact 6-table table-level grant matrix (`audit_logs`, `plans`, `roles`, `subscriptions`, `tenant_memberships`, `usage_records`), exact column-level grants (`users`, `tenants`, `tenant_memberships`), `0` sequence grants, and `0` default ACLs verified in `packages/database/src/__tests__/rls.integration.test.ts`.
  - Exact non-deleted user count query (`client.user.count({ where: { status: { not: 'DELETED' } } })`) verified directly against `platform_admin_user` without granting `users.deleted_at` (all `users` queries filter/select only on `id, email, name, status, is_platform_admin`).
  - All Phase 4 API endpoints (`GET /overview`, `GET /tenants`, `GET /tenants/:tenantId`, `PATCH /tenants/:tenantId/status`, `GET /tenants/:tenantId/memberships`, `PATCH /tenants/:tenantId/memberships/:membershipId/status`, `DELETE /tenants/:tenantId/memberships/:membershipId`) pass end-to-end against `platform_admin_user` in `apps/api/src/__tests__/platform-admin.integration.test.ts`.
- **Negative Verification**:
  - `platform_admin_user` receives `permission denied` on `SELECT` from `auth_tokens`, `sessions`, `api_keys`, `messages`, `whatsapp_business_accounts`, and `_prisma_migrations`.
  - `platform_admin_user` receives `permission denied` on `SELECT password_hash FROM "users"`, `SELECT deleted_at FROM "users"`, `SELECT settings_json FROM "tenants"`, `UPDATE "tenants" SET name = ...`, `UPDATE "tenants" SET slug = ...`, `UPDATE "tenant_memberships" SET role_id = ...`, and `UPDATE "tenant_memberships" SET tenant_id = ...`.
  - `platform_admin_user` receives `permission denied` on `DELETE FROM "tenants"`, `UPDATE "users"`, and `UPDATE`/`DELETE` on `audit_logs`.
  - `platform_admin_user` cannot `SET ROLE` to `app_user`, `auth_system_user`, or `webhook_ingest_user`; `app_user` and `auth_system_user` cannot `SET ROLE platform_admin_user`.
  - `platform_admin_user` sees `0` rows in `subscriptions` and `usage_records` without `withTenantContext(tenantId)`.
  - API startup fails closed (`exit code 1`) when `PLATFORM_ADMIN_DATABASE_URL` is unreachable or uses `app_user`.

---

## 4. Tenant Owner Concurrency, CSRF/Cookies & Regression Results

- **Tenant Owner Concurrency**: `lockTenantForUpdate()` (`SELECT id FROM "tenants" WHERE id = $1::uuid FOR UPDATE`) serializes concurrent owner suspensions/removals per tenant inside `$transaction`; competing two-owner suspend/delete requests return `[200, 409]` (`LAST_TENANT_OWNER_PROTECTED`), leaving `1` active owner and `1` audit log.
- **Cookies & CSRF/CORS**: `wa_access` and `wa_refresh` are `HttpOnly`; `wa_csrf` is JS-readable for `credentialsCsrfInterceptor` (`X-CSRF-Token`), validated with `timingSafeEqual` in `requireCsrf`; `cors()` rejects unauthorized `Origin` headers.

| Check           | Command                | Result                                                                                                                             |
| --------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Formatting      | `npm run format:check` | **PASS** (All matched files use Prettier code style)                                                                               |
| Linting         | `npm run lint`         | **PASS** (0 errors, 0 warnings)                                                                                                    |
| Typecheck       | `npm run typecheck`    | **PASS** (All 8 workspaces passed)                                                                                                 |
| Database Tests  | `npm run test:db`      | **PASS** (2 files, **11/11** tests passed)                                                                                         |
| API Tests       | `npm run test:api`     | **PASS** (4 files, **22/22** tests passed)                                                                                         |
| Worker Tests    | `npm run test:worker`  | **PASS** (1 file, **2/2** tests passed)                                                                                            |
| Web Tests       | `npm run test:web`     | **PASS** (3 files, **9/9** tests passed)                                                                                           |
| Workspace Build | `npm run build`        | **PASS** (All packages, API, worker, and Angular production build; 1 Angular initial budget warning at `605.55 kB` vs `600.00 kB`) |

---

## 5. Remaining Limitations & Recommendation

1. Single API process couples `platform_admin_user` DB availability to tenant API startup (documented in `SECURITY_GUIDELINES.md` and `ADR-013` for future separation to `admin.example.com`).
2. Unauthorized CORS `Origin` error returns HTTP `500` without `Access-Control-Allow-Origin` rather than `403`.
3. Angular initial bundle is `605.55 kB` (`5.55 kB` above the `600.00 kB` warning budget).

**Final Recommendation: PASS for Phase 4.**
