-- ============================================================================
-- Phase 6 Audit Hardening:
-- 1. Track processing_started_at for stale PROCESSING crash recovery
-- 2. Enforce column-level SELECT/UPDATE grants for webhook_ingest_user
-- 3. Restrict webhook_events_update_policy for webhook_ingest_user
-- ============================================================================

ALTER TABLE "webhook_events"
  ADD COLUMN "processing_started_at" TIMESTAMPTZ(6);

CREATE INDEX "webhook_events_status_processing_started_at_idx"
  ON "webhook_events"("status", "processing_started_at");

-- Restrict webhook_ingest_user to exact lookup columns on Meta asset tables
REVOKE SELECT ON TABLE "whatsapp_business_accounts" FROM webhook_ingest_user;
GRANT SELECT ("id", "tenant_id", "meta_waba_id")
  ON TABLE "whatsapp_business_accounts" TO webhook_ingest_user;

REVOKE SELECT ON TABLE "phone_numbers" FROM webhook_ingest_user;
GRANT SELECT ("id", "tenant_id", "waba_id", "meta_phone_number_id")
  ON TABLE "phone_numbers" TO webhook_ingest_user;

-- Restrict webhook_ingest_user to exact lifecycle columns on webhook_events UPDATE
REVOKE UPDATE ON TABLE "webhook_events" FROM webhook_ingest_user;
GRANT UPDATE ("status", "dispatched_at", "last_error", "processing_started_at")
  ON TABLE "webhook_events" TO webhook_ingest_user;

-- Prevent webhook_ingest_user from updating terminal (PROCESSED, QUARANTINED, DEAD_LETTER)
-- or tenantless webhook_events rows while preserving app_user tenant RLS.
DROP POLICY IF EXISTS webhook_events_update_policy ON "webhook_events";
CREATE POLICY webhook_events_update_policy ON "webhook_events"
  FOR UPDATE
  USING (
    (
      CURRENT_USER = 'app_user'
      AND "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    )
    OR (
      CURRENT_USER = 'webhook_ingest_user'
      AND "tenant_id" IS NOT NULL
      AND "status" IN ('PENDING', 'FAILED', 'PROCESSING')
    )
    OR CURRENT_USER = 'platform_admin_user'
  )
  WITH CHECK (
    (
      CURRENT_USER = 'app_user'
      AND "tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    )
    OR (
      CURRENT_USER = 'webhook_ingest_user'
      AND "tenant_id" IS NOT NULL
      AND "status" IN ('PENDING', 'FAILED', 'PROCESSING', 'DEAD_LETTER')
    )
    OR CURRENT_USER = 'platform_admin_user'
  );
