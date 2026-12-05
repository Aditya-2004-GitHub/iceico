-- Phase 10.4.2: Durable Campaign Dispatch Engine (Non-Sending Preparation)

ALTER TABLE "campaigns"
  ADD COLUMN IF NOT EXISTS "paused_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "dispatch_owner_id" UUID,
  ADD COLUMN IF NOT EXISTS "dispatch_generation" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "dispatch_lease_expires_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "dispatch_enqueued_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "dispatch_prepared_at" TIMESTAMPTZ(6),
  ADD COLUMN IF NOT EXISTS "dispatch_error" VARCHAR(500);

CREATE INDEX IF NOT EXISTS "campaigns_status_dispatch_lease_expires_at_idx"
  ON "campaigns"("status", "dispatch_lease_expires_at");

CREATE UNIQUE INDEX IF NOT EXISTS "campaign_recipients_tenant_id_message_id_key"
  ON "campaign_recipients"("tenant_id", "message_id");

CREATE INDEX IF NOT EXISTS "campaign_recipients_tenant_id_campaign_id_status_id_idx"
  ON "campaign_recipients"("tenant_id", "campaign_id", "status", "id");
