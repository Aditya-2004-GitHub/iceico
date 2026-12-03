-- Phase 9: Shared Inbox & Realtime
ALTER TABLE "conversations"
  ADD COLUMN IF NOT EXISTS "unread_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "last_message_preview" VARCHAR(240),
  ADD COLUMN IF NOT EXISTS "closed_at" TIMESTAMPTZ(6);

CREATE INDEX IF NOT EXISTS "conversations_tenant_id_assigned_user_id_status_last_message_at_idx"
  ON "conversations"("tenant_id", "assigned_user_id", "status", "last_message_at" DESC);

CREATE INDEX IF NOT EXISTS "conversations_tenant_id_unread_count_idx"
  ON "conversations"("tenant_id", "unread_count");
