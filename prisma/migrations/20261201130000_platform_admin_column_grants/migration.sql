-- ============================================================================
-- Phase 4 Final Hardening: Column-Level Least-Privilege Grants for platform_admin_user
-- ============================================================================
-- Replaces broad table-level SELECT/UPDATE on users, tenants, and
-- tenant_memberships with explicit column-level grants.

-- 1. users: restrict SELECT to safe non-secret profile/status columns only
REVOKE SELECT ON TABLE "users" FROM platform_admin_user;
GRANT SELECT (id, email, name, status, is_platform_admin) ON TABLE "users" TO platform_admin_user;

-- 2. tenants: restrict SELECT to safe columns (exclude settings_json) and UPDATE to lifecycle status + @updatedAt
REVOKE SELECT, UPDATE ON TABLE "tenants" FROM platform_admin_user;
GRANT SELECT (id, name, slug, status, plan_id, timezone, created_at, updated_at, deleted_at) ON TABLE "tenants" TO platform_admin_user;
GRANT UPDATE (status, updated_at) ON TABLE "tenants" TO platform_admin_user;

-- 3. tenant_memberships: restrict UPDATE to status + @updatedAt (preserve SELECT and DELETE)
REVOKE UPDATE ON TABLE "tenant_memberships" FROM platform_admin_user;
GRANT UPDATE (status, updated_at) ON TABLE "tenant_memberships" TO platform_admin_user;
