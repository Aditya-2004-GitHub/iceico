-- Phase: WhatsApp Quoted Replies on messages (additive, nullable, tenant-isolated)
ALTER TABLE "messages"
  ADD COLUMN "reply_to_message_id" UUID,
  ADD COLUMN "reply_to_meta_message_id" VARCHAR(128);

CREATE INDEX "messages_tenant_id_reply_to_message_id_idx"
  ON "messages"("tenant_id", "reply_to_message_id");

CREATE INDEX "messages_tenant_id_reply_to_meta_message_id_idx"
  ON "messages"("tenant_id", "reply_to_meta_message_id");

ALTER TABLE "messages"
  ADD CONSTRAINT "messages_tenant_id_reply_to_message_id_fkey"
  FOREIGN KEY ("tenant_id", "reply_to_message_id")
  REFERENCES "messages"("tenant_id", "id")
  ON DELETE NO ACTION
  ON UPDATE NO ACTION;
