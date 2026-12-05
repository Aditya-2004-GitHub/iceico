-- CreateEnum
DO $$
BEGIN
  CREATE TYPE "CampaignMaterializationStatus" AS ENUM ('NOT_STARTED', 'IN_PROGRESS', 'COMPLETED', 'FAILED');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  CREATE TYPE "CampaignExclusionReason" AS ENUM ('INVALID_PHONE', 'ARCHIVED_CONTACT', 'CONSENT_OPTED_OUT', 'CONSENT_UNKNOWN');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- AlterTable: campaigns
ALTER TABLE "campaigns"
  ADD COLUMN IF NOT EXISTS "materialization_status" "CampaignMaterializationStatus" NOT NULL DEFAULT 'NOT_STARTED',
  ADD COLUMN IF NOT EXISTS "materialized_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "audience_summary_json" JSONB NOT NULL DEFAULT '{}';

-- AlterTable: campaign_recipients
ALTER TABLE "campaign_recipients"
  ADD COLUMN IF NOT EXISTS "snapshot_version" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "snapshot_json" JSONB NOT NULL DEFAULT '{}';

-- CreateTable: campaign_audience_exclusions
CREATE TABLE IF NOT EXISTS "campaign_audience_exclusions" (
  "id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "campaign_id" UUID NOT NULL,
  "contact_id" UUID NOT NULL,
  "reason" "CampaignExclusionReason" NOT NULL,
  "detail" VARCHAR(255),
  "snapshot_json" JSONB NOT NULL DEFAULT '{}',
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "campaign_audience_exclusions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "campaign_audience_exclusions_campaign_id_contact_id_key"
  ON "campaign_audience_exclusions"("campaign_id", "contact_id");

CREATE INDEX IF NOT EXISTS "campaign_audience_exclusions_tenant_id_campaign_id_reason_idx"
  ON "campaign_audience_exclusions"("tenant_id", "campaign_id", "reason");

DO $$
BEGIN
  ALTER TABLE "campaign_audience_exclusions"
    ADD CONSTRAINT "campaign_audience_exclusions_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "campaign_audience_exclusions"
    ADD CONSTRAINT "campaign_audience_exclusions_tenant_id_campaign_id_fkey"
    FOREIGN KEY ("tenant_id", "campaign_id") REFERENCES "campaigns"("tenant_id", "id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE "campaign_audience_exclusions"
    ADD CONSTRAINT "campaign_audience_exclusions_tenant_id_contact_id_fkey"
    FOREIGN KEY ("tenant_id", "contact_id") REFERENCES "contacts"("tenant_id", "id")
    ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- Enable & force RLS and grant least-privilege access to app_user
ALTER TABLE "campaign_audience_exclusions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "campaign_audience_exclusions" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON "campaign_audience_exclusions";
CREATE POLICY tenant_isolation_policy ON "campaign_audience_exclusions"
  FOR ALL
  USING ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "campaign_audience_exclusions" TO app_user;
