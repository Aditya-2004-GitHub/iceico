-- CreateEnum
DO $$
BEGIN
  CREATE TYPE "CampaignType" AS ENUM ('BROADCAST', 'SCHEDULED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- AlterEnum
ALTER TYPE "CampaignStatus" ADD VALUE IF NOT EXISTS 'QUEUED';
ALTER TYPE "CampaignStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';

-- AlterEnum
ALTER TYPE "CampaignRecipientStatus" ADD VALUE IF NOT EXISTS 'PROCESSING';
ALTER TYPE "CampaignRecipientStatus" ADD VALUE IF NOT EXISTS 'UNKNOWN';
ALTER TYPE "CampaignRecipientStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';

-- AlterTable: campaigns
ALTER TABLE "campaigns"
  ALTER COLUMN "template_id" DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS "description" VARCHAR(500),
  ADD COLUMN IF NOT EXISTS "campaign_type" "CampaignType" NOT NULL DEFAULT 'BROADCAST',
  ADD COLUMN IF NOT EXISTS "config_json" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS "started_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "completed_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "cancelled_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "updated_by_user_id" UUID;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "campaigns_tenant_id_created_at_idx" ON "campaigns"("tenant_id", "created_at" DESC);

-- AddForeignKey
DO $$
BEGIN
  ALTER TABLE "campaigns"
    ADD CONSTRAINT "campaigns_tenant_id_updated_by_user_id_fkey"
    FOREIGN KEY ("tenant_id", "updated_by_user_id")
    REFERENCES "tenant_memberships"("tenant_id", "user_id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- AlterTable: campaign_recipients
ALTER TABLE "campaign_recipients"
  ADD COLUMN IF NOT EXISTS "failure_message" VARCHAR(500),
  ADD COLUMN IF NOT EXISTS "queued_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "sent_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "delivered_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "read_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "failed_at" TIMESTAMPTZ(6);

-- Seed campaign permissions and assign to Tenant Owner system role
INSERT INTO "permissions" ("id", "key", "description")
VALUES
  (gen_random_uuid(), 'campaigns:read', 'View tenant campaigns, recipients, and statistics'),
  (gen_random_uuid(), 'campaigns:write', 'Create, update, and delete draft campaigns')
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r
JOIN "permissions" p ON p."key" IN ('campaigns:read', 'campaigns:write')
WHERE r."tenant_id" IS NULL AND r."name" = 'Tenant Owner'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
