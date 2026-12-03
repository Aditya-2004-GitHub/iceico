-- ============================================================================
-- Phase 8: Core WhatsApp Messaging Engine Schema, Composite FKs & Append-Only Events
-- ============================================================================

ALTER TYPE "MessageStatus" ADD VALUE IF NOT EXISTS 'PROCESSING';
ALTER TYPE "MessageStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';

ALTER TABLE "messages"
  ADD COLUMN "waba_id" UUID,
  ADD COLUMN "phone_number_id" UUID,
  ADD COLUMN "contact_id" UUID,
  ADD COLUMN "purpose" VARCHAR(80) NOT NULL DEFAULT 'whatsapp_transactional',
  ADD COLUMN "template_id" UUID,
  ADD COLUMN "template_name" VARCHAR(160),
  ADD COLUMN "template_language" VARCHAR(32),
  ADD COLUMN "idempotency_key" VARCHAR(190),
  ADD COLUMN "failure_code" VARCHAR(64),
  ADD COLUMN "failure_message" VARCHAR(500),
  ADD COLUMN "attempt_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "processing_started_at" TIMESTAMPTZ(6),
  ADD COLUMN "dispatched_at" TIMESTAMPTZ(6),
  ADD COLUMN "delivered_at" TIMESTAMPTZ(6),
  ADD COLUMN "read_at" TIMESTAMPTZ(6),
  ADD COLUMN "failed_at" TIMESTAMPTZ(6),
  ADD COLUMN "cancelled_at" TIMESTAMPTZ(6);

CREATE UNIQUE INDEX "messages_tenant_id_idempotency_key_key"
  ON "messages"("tenant_id", "idempotency_key");

CREATE INDEX "messages_tenant_id_contact_id_created_at_idx"
  ON "messages"("tenant_id", "contact_id", "created_at" DESC);

CREATE INDEX "messages_tenant_id_status_created_at_idx"
  ON "messages"("tenant_id", "status", "created_at" DESC);

CREATE INDEX "messages_status_processing_started_at_idx"
  ON "messages"("status", "processing_started_at");

CREATE INDEX "messages_status_dispatched_at_created_at_idx"
  ON "messages"("status", "dispatched_at", "created_at");

ALTER TABLE "messages"
  ADD CONSTRAINT "messages_tenant_id_waba_id_fkey"
  FOREIGN KEY ("tenant_id", "waba_id") REFERENCES "whatsapp_business_accounts"("tenant_id", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "messages"
  ADD CONSTRAINT "messages_tenant_id_phone_number_id_fkey"
  FOREIGN KEY ("tenant_id", "phone_number_id") REFERENCES "phone_numbers"("tenant_id", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "messages"
  ADD CONSTRAINT "messages_tenant_id_contact_id_fkey"
  FOREIGN KEY ("tenant_id", "contact_id") REFERENCES "contacts"("tenant_id", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "messages"
  ADD CONSTRAINT "messages_tenant_id_template_id_fkey"
  FOREIGN KEY ("tenant_id", "template_id") REFERENCES "message_templates"("tenant_id", "id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "message_events"
  ADD COLUMN "previous_status" "MessageStatus",
  ADD COLUMN "source" VARCHAR(64) NOT NULL DEFAULT 'system',
  ADD COLUMN "provider_timestamp" TIMESTAMPTZ(6),
  ADD COLUMN "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE UNIQUE INDEX "message_events_tenant_id_provider_event_id_key"
  ON "message_events"("tenant_id", "provider_event_id");

-- Enforce append-only message_events audit history for app_user
REVOKE UPDATE, DELETE ON TABLE "message_events" FROM app_user;
