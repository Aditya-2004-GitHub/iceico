-- CreateEnum
CREATE TYPE "MediaType" AS ENUM ('IMAGE', 'DOCUMENT', 'VIDEO');

-- CreateEnum
CREATE TYPE "MediaOrigin" AS ENUM ('USER_UPLOAD', 'META_INBOUND');

-- CreateEnum
CREATE TYPE "MediaProcessingStatus" AS ENUM ('PENDING', 'READY', 'FAILED');

-- CreateEnum
CREATE TYPE "MediaScanStatus" AS ENUM ('PENDING', 'CLEAN', 'INFECTED', 'SKIPPED');

-- AlterTable
ALTER TABLE "messages" ADD COLUMN     "caption" VARCHAR(1024),
ADD COLUMN     "media_asset_id" UUID;

-- CreateTable
CREATE TABLE "media_assets" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "origin" "MediaOrigin" NOT NULL,
    "media_type" "MediaType" NOT NULL,
    "mime_type" VARCHAR(127) NOT NULL,
    "original_filename" VARCHAR(255),
    "storage_key" VARCHAR(512) NOT NULL,
    "file_size" INTEGER NOT NULL,
    "checksum_sha256" CHAR(64) NOT NULL,
    "processing_status" "MediaProcessingStatus" NOT NULL DEFAULT 'PENDING',
    "scan_status" "MediaScanStatus" NOT NULL DEFAULT 'PENDING',
    "failure_code" VARCHAR(64),
    "failure_message" VARCHAR(500),
    "uploaded_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "media_assets_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "media_assets_file_size_check" CHECK ("file_size" >= 0)
);

-- CreateTable
CREATE TABLE "media_asset_meta_uploads" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "media_asset_id" UUID NOT NULL,
    "phone_number_id" UUID NOT NULL,
    "meta_media_id" VARCHAR(128) NOT NULL,
    "uploaded_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "media_asset_meta_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "media_assets_storage_key_key" ON "media_assets"("storage_key");

-- CreateIndex
CREATE INDEX "media_assets_tenant_id_created_at_idx" ON "media_assets"("tenant_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "media_assets_tenant_id_processing_status_idx" ON "media_assets"("tenant_id", "processing_status");

-- CreateIndex
CREATE UNIQUE INDEX "media_assets_tenant_id_id_key" ON "media_assets"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "media_asset_meta_uploads_media_asset_id_idx" ON "media_asset_meta_uploads"("media_asset_id");

-- CreateIndex
CREATE INDEX "media_asset_meta_uploads_phone_number_id_idx" ON "media_asset_meta_uploads"("phone_number_id");

-- CreateIndex
CREATE INDEX "media_asset_meta_uploads_tenant_id_expires_at_idx" ON "media_asset_meta_uploads"("tenant_id", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "media_asset_meta_uploads_tenant_id_media_asset_id_phone_num_key" ON "media_asset_meta_uploads"("tenant_id", "media_asset_id", "phone_number_id");

-- CreateIndex
CREATE INDEX "messages_tenant_id_media_asset_id_idx" ON "messages"("tenant_id", "media_asset_id");

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_tenant_id_media_asset_id_fkey" FOREIGN KEY ("tenant_id", "media_asset_id") REFERENCES "media_assets"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_tenant_id_uploaded_by_user_id_fkey" FOREIGN KEY ("tenant_id", "uploaded_by_user_id") REFERENCES "tenant_memberships"("tenant_id", "user_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media_asset_meta_uploads" ADD CONSTRAINT "media_asset_meta_uploads_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media_asset_meta_uploads" ADD CONSTRAINT "media_asset_meta_uploads_tenant_id_media_asset_id_fkey" FOREIGN KEY ("tenant_id", "media_asset_id") REFERENCES "media_assets"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "media_asset_meta_uploads" ADD CONSTRAINT "media_asset_meta_uploads_tenant_id_phone_number_id_fkey" FOREIGN KEY ("tenant_id", "phone_number_id") REFERENCES "phone_numbers"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Enable & force RLS and grant least-privilege access to app_user
ALTER TABLE "media_assets" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "media_assets" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON "media_assets";
CREATE POLICY tenant_isolation_policy ON "media_assets"
  FOR ALL
  USING ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "media_assets" TO app_user;

ALTER TABLE "media_asset_meta_uploads" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "media_asset_meta_uploads" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON "media_asset_meta_uploads";
CREATE POLICY tenant_isolation_policy ON "media_asset_meta_uploads"
  FOR ALL
  USING ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "media_asset_meta_uploads" TO app_user;
