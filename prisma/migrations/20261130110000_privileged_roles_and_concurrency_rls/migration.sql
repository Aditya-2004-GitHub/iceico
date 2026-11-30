-- ============================================================================
-- Phase 3 Security Correction: Dedicated Privileged Roles, Hardened Audit Logs,
-- Removal of app.current_scope GUC Trust, and Concurrency-Safe Role Integrity
-- ============================================================================

-- 1. Create dedicated least-privilege PostgreSQL roles (passwords provisioned externally)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth_system_user') THEN
    CREATE ROLE auth_system_user
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'webhook_ingest_user') THEN
    CREATE ROLE webhook_ingest_user
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_admin_user') THEN
    CREATE ROLE platform_admin_user
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

-- Least-privilege grants per role
GRANT USAGE ON SCHEMA public TO auth_system_user, webhook_ingest_user, platform_admin_user;

-- auth_system_user: append-only auth audit insertion only
GRANT INSERT ON TABLE "audit_logs" TO auth_system_user;

-- webhook_ingest_user: webhook_events ingestion & asset lookup only
GRANT SELECT, INSERT, UPDATE ON TABLE "webhook_events" TO webhook_ingest_user;
GRANT SELECT ON TABLE "phone_numbers", "whatsapp_business_accounts" TO webhook_ingest_user;

-- platform_admin_user: platform administration (audit_logs remains append-only)
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO platform_admin_user;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO platform_admin_user;
REVOKE UPDATE, DELETE ON TABLE "audit_logs" FROM platform_admin_user;

-- 2. Replace custom GUC (app.current_scope) policies with unforgeable CURRENT_USER checks

-- tenant_memberships
DROP POLICY IF EXISTS tenant_membership_select_policy ON "tenant_memberships";
DROP POLICY IF EXISTS tenant_membership_write_policy ON "tenant_memberships";

CREATE POLICY tenant_membership_select_policy ON "tenant_memberships"
  FOR SELECT
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR "user_id" = NULLIF(current_setting('app.current_user_id', true), '')::uuid
    OR CURRENT_USER = 'platform_admin_user'
  );

CREATE POLICY tenant_membership_write_policy ON "tenant_memberships"
  FOR ALL
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR CURRENT_USER = 'platform_admin_user'
  )
  WITH CHECK (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR CURRENT_USER = 'platform_admin_user'
  );

-- roles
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
    OR CURRENT_USER = 'platform_admin_user'
  );

CREATE POLICY roles_write_policy ON "roles"
  FOR ALL
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR CURRENT_USER = 'platform_admin_user'
  )
  WITH CHECK (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR CURRENT_USER = 'platform_admin_user'
  );

-- role_permissions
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
          OR CURRENT_USER = 'platform_admin_user'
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
          OR CURRENT_USER = 'platform_admin_user'
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM "roles" r
      WHERE r.id = "role_permissions"."role_id"
        AND (
          r.tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
          OR CURRENT_USER = 'platform_admin_user'
        )
    )
  );

-- audit_logs: strict tenant actor validation + dedicated roles for platform/auth audits
DROP POLICY IF EXISTS audit_logs_select_policy ON "audit_logs";
DROP POLICY IF EXISTS audit_logs_insert_policy ON "audit_logs";

CREATE POLICY audit_logs_select_policy ON "audit_logs"
  FOR SELECT
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR CURRENT_USER = 'platform_admin_user'
  );

CREATE POLICY audit_logs_insert_policy ON "audit_logs"
  FOR INSERT
  WITH CHECK (
    (
      CURRENT_USER = 'app_user'
      AND "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
      AND "actor_user_id" IS NOT NULL
      AND "actor_user_id" = NULLIF(current_setting('app.current_user_id', true), '')::uuid
    )
    OR (
      CURRENT_USER = 'auth_system_user'
      AND "tenant_id" IS NULL
    )
    OR CURRENT_USER = 'platform_admin_user'
  );

-- webhook_events: dedicated webhook_ingest_user & platform_admin_user roles
DROP POLICY IF EXISTS webhook_events_select_policy ON "webhook_events";
DROP POLICY IF EXISTS webhook_events_insert_policy ON "webhook_events";
DROP POLICY IF EXISTS webhook_events_update_policy ON "webhook_events";
DROP POLICY IF EXISTS webhook_events_delete_policy ON "webhook_events";

CREATE POLICY webhook_events_select_policy ON "webhook_events"
  FOR SELECT
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR CURRENT_USER IN ('webhook_ingest_user', 'platform_admin_user')
  );

CREATE POLICY webhook_events_insert_policy ON "webhook_events"
  FOR INSERT
  WITH CHECK (
    CURRENT_USER IN ('webhook_ingest_user', 'platform_admin_user')
  );

CREATE POLICY webhook_events_update_policy ON "webhook_events"
  FOR UPDATE
  USING (
    CURRENT_USER IN ('webhook_ingest_user', 'platform_admin_user')
  )
  WITH CHECK (
    CURRENT_USER IN ('webhook_ingest_user', 'platform_admin_user')
  );

CREATE POLICY webhook_events_delete_policy ON "webhook_events"
  FOR DELETE
  USING (
    CURRENT_USER = 'platform_admin_user'
  );

-- 3. Concurrency-safe role assignment integrity (FOR SHARE row lock on roles)
CREATE OR REPLACE FUNCTION enforce_membership_role_tenant()
RETURNS TRIGGER AS $$
DECLARE
  v_role_tenant_id uuid;
  v_is_system boolean;
BEGIN
  -- Acquire FOR SHARE lock on the referenced role row so concurrent UPDATEs on roles
  -- serialize with membership insertion/update under READ COMMITTED isolation.
  SELECT tenant_id, is_system
  INTO v_role_tenant_id, v_is_system
  FROM roles
  WHERE id = NEW.role_id
  FOR SHARE;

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
