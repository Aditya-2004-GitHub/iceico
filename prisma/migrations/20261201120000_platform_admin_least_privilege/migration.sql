-- ============================================================================
-- Phase 4 Security Hardening: Least-Privilege Grants for platform_admin_user
-- ============================================================================
-- Replaces the broad Phase 3 GRANT ALL TABLES/SEQUENCES with the exact minimum
-- table privileges required by Phase 4 Platform Admin operations.

REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM platform_admin_user;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM platform_admin_user;

-- Tenants: directory listing, detail inspection, FOR UPDATE row locking, status updates
GRANT SELECT, UPDATE ON TABLE "tenants" TO platform_admin_user;

-- Read-only reference/user/summary tables required by Phase 4 endpoints
GRANT SELECT ON TABLE "users", "plans", "roles", "subscriptions", "usage_records" TO platform_admin_user;

-- Tenant memberships: inspection, suspension/reactivation, and removal
GRANT SELECT, UPDATE, DELETE ON TABLE "tenant_memberships" TO platform_admin_user;

-- Audit logs: append-only (UPDATE and DELETE remain revoked)
GRANT SELECT, INSERT ON TABLE "audit_logs" TO platform_admin_user;
