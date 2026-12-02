-- ============================================================================
-- Phase 6: Durable Webhook Ingestion Schema & Least-Privilege RLS Policies
-- ============================================================================

CREATE TYPE "WebhookEventStatus" AS ENUM (
  'PENDING',
  'PROCESSING',
  'PROCESSED',
  'FAILED',
  'QUARANTINED',
  'DEAD_LETTER'
);

ALTER TABLE "webhook_events"
  ADD COLUMN "meta_waba_id" VARCHAR(64),
  ADD COLUMN "meta_phone_number_id" VARCHAR(64),
  ADD COLUMN "event_type" VARCHAR(80) NOT NULL DEFAULT 'unknown',
  ADD COLUMN "event_timestamp" TIMESTAMPTZ(6),
  ADD COLUMN "status" "WebhookEventStatus" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN "attempt_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "last_error" VARCHAR(500),
  ADD COLUMN "dispatched_at" TIMESTAMPTZ(6);

CREATE INDEX "webhook_events_status_dispatched_at_received_at_idx"
  ON "webhook_events"("status", "dispatched_at", "received_at");

-- Allow webhook_ingest_user to resolve server-side phone_number -> WABA -> tenant mappings
-- without weakening tenant isolation on writes or app_user reads.
DROP POLICY IF EXISTS tenant_isolation_policy ON "whatsapp_business_accounts";
CREATE POLICY waba_select_policy ON "whatsapp_business_accounts"
  FOR SELECT
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR CURRENT_USER = 'webhook_ingest_user'
  );
CREATE POLICY waba_insert_policy ON "whatsapp_business_accounts"
  FOR INSERT
  WITH CHECK ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
CREATE POLICY waba_update_policy ON "whatsapp_business_accounts"
  FOR UPDATE
  USING ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
CREATE POLICY waba_delete_policy ON "whatsapp_business_accounts"
  FOR DELETE
  USING ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_policy ON "phone_numbers";
CREATE POLICY phone_numbers_select_policy ON "phone_numbers"
  FOR SELECT
  USING (
    "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    OR CURRENT_USER = 'webhook_ingest_user'
  );
CREATE POLICY phone_numbers_insert_policy ON "phone_numbers"
  FOR INSERT
  WITH CHECK ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
CREATE POLICY phone_numbers_update_policy ON "phone_numbers"
  FOR UPDATE
  USING ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
CREATE POLICY phone_numbers_delete_policy ON "phone_numbers"
  FOR DELETE
  USING ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Allow tenant-scoped worker (app_user) to update its own tenant's webhook_events status
DROP POLICY IF EXISTS webhook_events_update_policy ON "webhook_events";
CREATE POLICY webhook_events_update_policy ON "webhook_events"
  FOR UPDATE
  USING (
    (
      CURRENT_USER = 'app_user'
      AND "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    )
    OR CURRENT_USER IN ('webhook_ingest_user', 'platform_admin_user')
  )
  WITH CHECK (
    (
      CURRENT_USER = 'app_user'
      AND "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    )
    OR CURRENT_USER IN ('webhook_ingest_user', 'platform_admin_user')
  );
