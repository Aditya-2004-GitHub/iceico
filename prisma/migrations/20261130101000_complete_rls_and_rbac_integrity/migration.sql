-- ============================================================================
-- Phase 3 Security Correction: Complete RLS, Cross-Tenant Role Integrity &
-- Least-Privilege Grants for app_user
-- ============================================================================

-- 1. Cross-tenant role assignment integrity trigger on tenant_memberships & roles
CREATE OR REPLACE FUNCTION enforce_membership_role_tenant()
RETURNS TRIGGER AS $$
DECLARE
  v_role_tenant_id uuid;
  v_is_system boolean;
BEGIN
  SELECT tenant_id, is_system
  INTO v_role_tenant_id, v_is_system
  FROM roles
  WHERE id = NEW.role_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Referenced role % does not exist', NEW.role_id
      USING ERRCODE = '23503';
  END IF;

  IF v_role_tenant_id IS NOT NULL AND v_role_tenant_id <> NEW.tenant_id THEN
    RAISE EXCEPTION 'Cross-tenant role assignment forbidden: membership tenant % cannot reference role tenant %',
      NEW.tenant_id, v_role_tenant_id
      USING ERRCODE = '23514';
  END IF;

  IF v_role_tenant_id IS NULL AND v_is_system = false THEN
    RAISE EXCEPTION 'Global non-system role % cannot be assigned to tenant membership', NEW.role_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_membership_role_tenant ON tenant_memberships;
CREATE TRIGGER trg_enforce_membership_role_tenant
  BEFORE INSERT OR UPDATE OF tenant_id, role_id ON tenant_memberships
  FOR EACH ROW
  EXECUTE FUNCTION enforce_membership_role_tenant();

CREATE OR REPLACE FUNCTION prevent_role_tenant_reassignment_violation()
RETURNS TRIGGER AS $$
BEGIN
  IF (NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.is_system IS DISTINCT FROM OLD.is_system) THEN
    IF EXISTS (
      SELECT 1
      FROM tenant_memberships tm
      WHERE tm.role_id = NEW.id
        AND (
          (NEW.tenant_id IS NOT NULL AND NEW.tenant_id <> tm.tenant_id)
          OR (NEW.tenant_id IS NULL AND NEW.is_system = false)
        )
    ) THEN
      RAISE EXCEPTION 'Cannot update role %: existing tenant_memberships would violate tenant/system role isolation', NEW.id
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_role_tenant_reassignment ON roles;
CREATE TRIGGER trg_prevent_role_tenant_reassignment
  BEFORE UPDATE OF tenant_id, is_system ON roles
  FOR EACH ROW
  EXECUTE FUNCTION prevent_role_tenant_reassignment_violation();

-- 2. RLS on tenant_memberships
ALTER TABLE "tenant_memberships" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tenant_memberships" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_membership_select_policy ON "tenant_memberships";
DROP POLICY IF EXISTS tenant_membership_write_policy ON "tenant_memberships";

CREATE POLICY tenant_membership_select_policy ON "tenant_memberships"
  FOR SELECT
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR "user_id" = NULLIF(current_setting('app.current_user_id', true), '')::uuid
    OR current_setting('app.current_scope', true) = 'platform_admin'
  );

CREATE POLICY tenant_membership_write_policy ON "tenant_memberships"
  FOR ALL
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR current_setting('app.current_scope', true) = 'platform_admin'
  )
  WITH CHECK (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR current_setting('app.current_scope', true) = 'platform_admin'
  );

-- 3. RLS on roles (tenant-owned + global system roles)
ALTER TABLE "roles" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS roles_select_policy ON "roles";
DROP POLICY IF EXISTS roles_write_policy ON "roles";

CREATE POLICY roles_select_policy ON "roles"
  FOR SELECT
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR (
      "tenant_id" IS NULL
      AND "is_system" = true
      AND (
        NULLIF(current_setting('app.current_tenant_id', true), '') IS NOT NULL
        OR NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
      )
    )
    OR current_setting('app.current_scope', true) = 'platform_admin'
  );

CREATE POLICY roles_write_policy ON "roles"
  FOR ALL
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR current_setting('app.current_scope', true) = 'platform_admin'
  )
  WITH CHECK (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR current_setting('app.current_scope', true) = 'platform_admin'
  );

-- 4. RLS on role_permissions (inherits parent role isolation)
ALTER TABLE "role_permissions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "role_permissions" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS role_permissions_select_policy ON "role_permissions";
DROP POLICY IF EXISTS role_permissions_write_policy ON "role_permissions";

CREATE POLICY role_permissions_select_policy ON "role_permissions"
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM "roles" r
      WHERE r.id = "role_permissions"."role_id"
        AND (
          r.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
          OR (
            r.tenant_id IS NULL
            AND r.is_system = true
            AND (
              NULLIF(current_setting('app.current_tenant_id', true), '') IS NOT NULL
              OR NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
            )
          )
          OR current_setting('app.current_scope', true) = 'platform_admin'
        )
    )
  );

CREATE POLICY role_permissions_write_policy ON "role_permissions"
  FOR ALL
  USING (
    EXISTS (
      SELECT 1 FROM "roles" r
      WHERE r.id = "role_permissions"."role_id"
        AND (
          r.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
          OR current_setting('app.current_scope', true) = 'platform_admin'
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM "roles" r
      WHERE r.id = "role_permissions"."role_id"
        AND (
          r.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
          OR current_setting('app.current_scope', true) = 'platform_admin'
        )
    )
  );

-- 5. RLS on audit_logs (append-only, strict tenant vs platform separation)
ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS audit_logs_select_policy ON "audit_logs";
DROP POLICY IF EXISTS audit_logs_insert_policy ON "audit_logs";

CREATE POLICY audit_logs_select_policy ON "audit_logs"
  FOR SELECT
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR current_setting('app.current_scope', true) = 'platform_admin'
  );

CREATE POLICY audit_logs_insert_policy ON "audit_logs"
  FOR INSERT
  WITH CHECK (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR (
      "tenant_id" IS NULL
      AND (
        NULLIF(current_setting('app.current_user_id', true), '') IS NOT NULL
        OR current_setting('app.current_scope', true) IN ('auth_system', 'platform_admin')
      )
    )
    OR current_setting('app.current_scope', true) = 'platform_admin'
  );

-- 6. RLS on webhook_events (unassigned events hidden from tenants)
ALTER TABLE "webhook_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "webhook_events" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS webhook_events_select_policy ON "webhook_events";
DROP POLICY IF EXISTS webhook_events_insert_policy ON "webhook_events";
DROP POLICY IF EXISTS webhook_events_update_policy ON "webhook_events";
DROP POLICY IF EXISTS webhook_events_delete_policy ON "webhook_events";

CREATE POLICY webhook_events_select_policy ON "webhook_events"
  FOR SELECT
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR current_setting('app.current_scope', true) IN ('platform_ingestion', 'platform_admin')
  );

CREATE POLICY webhook_events_insert_policy ON "webhook_events"
  FOR INSERT
  WITH CHECK (
    current_setting('app.current_scope', true) IN ('platform_ingestion', 'platform_admin')
  );

CREATE POLICY webhook_events_update_policy ON "webhook_events"
  FOR UPDATE
  USING (
    current_setting('app.current_scope', true) IN ('platform_ingestion', 'platform_admin')
  )
  WITH CHECK (
    current_setting('app.current_scope', true) IN ('platform_ingestion', 'platform_admin')
  );

CREATE POLICY webhook_events_delete_policy ON "webhook_events"
  FOR DELETE
  USING (
    current_setting('app.current_scope', true) = 'platform_admin'
  );

-- 7. Tighten least-privilege grants for app_user
REVOKE UPDATE, DELETE ON TABLE "audit_logs" FROM app_user;
REVOKE INSERT, UPDATE, DELETE ON TABLE "plans" FROM app_user;
REVOKE INSERT, UPDATE, DELETE ON TABLE "permissions" FROM app_user;
REVOKE DELETE ON TABLE "webhook_events" FROM app_user;
