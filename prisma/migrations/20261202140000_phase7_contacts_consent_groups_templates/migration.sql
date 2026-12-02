-- ============================================================================
-- Phase 7: Contacts, Consent, Groups & WhatsApp Templates Extensions
-- ============================================================================

ALTER TABLE "message_templates"
  ADD COLUMN "provider_metadata_json" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "last_synced_at" TIMESTAMPTZ(6);

CREATE INDEX "message_templates_tenant_id_waba_id_language_category_idx"
  ON "message_templates"("tenant_id", "waba_id", "language", "category");

ALTER TABLE "contacts"
  ADD COLUMN "email" VARCHAR(255),
  ADD COLUMN "source" VARCHAR(80) NOT NULL DEFAULT 'manual',
  ADD COLUMN "last_consent_at" TIMESTAMPTZ(6),
  ADD COLUMN "last_consent_source" VARCHAR(120);

CREATE INDEX "contacts_tenant_id_deleted_at_created_at_idx"
  ON "contacts"("tenant_id", "deleted_at", "created_at" DESC);

CREATE INDEX "contacts_tenant_id_consent_status_idx"
  ON "contacts"("tenant_id", "consent_status");

ALTER TABLE "contact_groups"
  ADD COLUMN "archived_at" TIMESTAMPTZ(6);

CREATE INDEX "contact_groups_tenant_id_archived_at_idx"
  ON "contact_groups"("tenant_id", "archived_at");

-- Enforce append-only historical consent records for app_user
REVOKE UPDATE ON TABLE "consent_records" FROM app_user;
