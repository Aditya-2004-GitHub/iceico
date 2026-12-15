-- CreateEnum
DO $$ BEGIN
  CREATE TYPE "InvitationStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REVOKED', 'EXPIRED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- CreateTable
CREATE TABLE IF NOT EXISTS "tenant_invitations" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "email" VARCHAR(255) NOT NULL,
    "name" VARCHAR(160),
    "role_id" UUID NOT NULL,
    "invited_by_user_id" UUID NOT NULL,
    "token_hash" VARCHAR(128) NOT NULL,
    "status" "InvitationStatus" NOT NULL DEFAULT 'PENDING',
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "accepted_at" TIMESTAMPTZ(6),
    "accepted_by_user_id" UUID,
    "revoked_at" TIMESTAMPTZ(6),
    "revoked_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tenant_invitations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "tenant_invitations_token_hash_key" ON "tenant_invitations"("token_hash");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "tenant_invitations_tenant_id_status_idx" ON "tenant_invitations"("tenant_id", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "tenant_invitations_tenant_id_email_idx" ON "tenant_invitations"("tenant_id", "email");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "tenant_invitations_expires_at_idx" ON "tenant_invitations"("expires_at");

-- AddForeignKey
DO $$ BEGIN
  ALTER TABLE "tenant_invitations" ADD CONSTRAINT "tenant_invitations_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "tenant_invitations" ADD CONSTRAINT "tenant_invitations_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "tenant_invitations" ADD CONSTRAINT "tenant_invitations_invited_by_user_id_fkey" FOREIGN KEY ("invited_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "tenant_invitations" ADD CONSTRAINT "tenant_invitations_accepted_by_user_id_fkey" FOREIGN KEY ("accepted_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "tenant_invitations" ADD CONSTRAINT "tenant_invitations_revoked_by_user_id_fkey" FOREIGN KEY ("revoked_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- RLS & Grants for tenant_invitations
ALTER TABLE "tenant_invitations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tenant_invitations" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_invitations_isolation_policy ON "tenant_invitations";
CREATE POLICY tenant_invitations_isolation_policy ON "tenant_invitations"
  FOR ALL
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR CURRENT_USER = 'platform_admin_user'
  )
  WITH CHECK (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR CURRENT_USER = 'platform_admin_user'
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "tenant_invitations" TO app_user;
GRANT SELECT ON TABLE "tenant_invitations" TO platform_admin_user;

-- Seed granular permissions and system role presets
INSERT INTO "permissions" ("id", "key", "description")
VALUES
  (gen_random_uuid(), 'team:read', 'View tenant team members and invitations'),
  (gen_random_uuid(), 'team:manage', 'Invite team members, change roles, and manage membership access'),
  (gen_random_uuid(), 'whatsapp:manage', 'Manage WhatsApp Business Accounts and phone numbers'),
  (gen_random_uuid(), 'contacts:browse', 'Browse all tenant contacts and groups'),
  (gen_random_uuid(), 'inbox:read_assigned', 'View conversations assigned to the current user'),
  (gen_random_uuid(), 'inbox:read_all', 'View all tenant conversations in Shared Inbox'),
  (gen_random_uuid(), 'inbox:assign', 'Assign or reassign conversations to team members'),
  (gen_random_uuid(), 'inbox:manage_status', 'Close or reopen permitted conversations'),
  (gen_random_uuid(), 'templates:manage', 'Sync and manage WhatsApp message templates')
ON CONFLICT ("key") DO UPDATE SET "description" = EXCLUDED."description";

-- Ensure Tenant Admin, Manager, Viewer system roles exist
INSERT INTO "roles" ("id", "tenant_id", "name", "is_system", "updated_at")
SELECT gen_random_uuid(), NULL, v."name", true, CURRENT_TIMESTAMP
FROM (VALUES ('Tenant Admin'), ('Manager'), ('Viewer')) AS v("name")
WHERE NOT EXISTS (
  SELECT 1 FROM "roles" r WHERE r."tenant_id" IS NULL AND r."name" = v."name"
);

-- Tenant Owner permissions
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."key" IN (
  'tenants:manage',
  'team:read',
  'team:manage',
  'whatsapp:manage',
  'contacts:read',
  'contacts:browse',
  'contacts:write',
  'inbox:read_assigned',
  'inbox:read_all',
  'inbox:assign',
  'inbox:manage_status',
  'messages:send',
  'templates:read',
  'templates:manage',
  'campaigns:read',
  'campaigns:write'
)
WHERE r."tenant_id" IS NULL AND r."name" = 'Tenant Owner'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

-- Tenant Admin permissions (no platform:admin, no tenants:manage billing/workspace deletion)
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."key" IN (
  'team:read',
  'team:manage',
  'whatsapp:manage',
  'contacts:read',
  'contacts:browse',
  'contacts:write',
  'inbox:read_assigned',
  'inbox:read_all',
  'inbox:assign',
  'inbox:manage_status',
  'messages:send',
  'templates:read',
  'templates:manage',
  'campaigns:read',
  'campaigns:write'
)
WHERE r."tenant_id" IS NULL AND r."name" = 'Tenant Admin'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

-- Manager permissions
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."key" IN (
  'team:read',
  'contacts:read',
  'contacts:browse',
  'inbox:read_assigned',
  'inbox:read_all',
  'inbox:assign',
  'inbox:manage_status',
  'messages:send'
)
WHERE r."tenant_id" IS NULL AND r."name" = 'Manager'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

-- Agent permissions: remove templates:read and unrestricted permissions, grant assigned inbox access
DELETE FROM "role_permissions" rp
USING "roles" r, "permissions" p
WHERE rp."role_id" = r."id"
  AND rp."permission_id" = p."id"
  AND r."tenant_id" IS NULL
  AND r."name" = 'Agent'
  AND p."key" NOT IN ('contacts:read', 'inbox:read_assigned', 'inbox:manage_status', 'messages:send');

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."key" IN (
  'contacts:read',
  'inbox:read_assigned',
  'inbox:manage_status',
  'messages:send'
)
WHERE r."tenant_id" IS NULL AND r."name" = 'Agent'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

-- Viewer permissions
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."key" IN (
  'contacts:read',
  'inbox:read_assigned'
)
WHERE r."tenant_id" IS NULL AND r."name" = 'Viewer'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
