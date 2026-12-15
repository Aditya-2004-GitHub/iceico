import {
  MediaOrigin,
  MediaProcessingStatus,
  MediaScanStatus,
  MediaType,
  Prisma,
  type DatabaseService,
} from '@whatsapp-saas/database';
import { ConflictError, ForbiddenError, NotFoundError } from '../../common/errors/app-error.js';
import type { MediaAssetDto } from './media.schema.js';

export interface MediaAssetRecord extends MediaAssetDto {
  storageKey: string;
}

function toMediaAssetRecord(row: {
  id: string;
  mediaType: MediaType;
  origin: MediaOrigin;
  mimeType: string;
  originalFilename: string | null;
  storageKey: string;
  fileSize: number;
  checksumSha256: string;
  processingStatus: MediaProcessingStatus;
  scanStatus: MediaScanStatus;
  createdAt: Date;
}): MediaAssetRecord {
  return {
    id: row.id,
    mediaType: row.mediaType,
    origin: row.origin,
    mimeType: row.mimeType,
    originalFilename: row.originalFilename,
    storageKey: row.storageKey,
    fileSize: row.fileSize,
    checksumSha256: row.checksumSha256,
    processingStatus: row.processingStatus,
    scanStatus: row.scanStatus,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toPublicMediaAssetDto(record: MediaAssetRecord): MediaAssetDto {
  return {
    id: record.id,
    mediaType: record.mediaType,
    origin: record.origin,
    mimeType: record.mimeType,
    originalFilename: record.originalFilename,
    fileSize: record.fileSize,
    checksumSha256: record.checksumSha256,
    processingStatus: record.processingStatus,
    scanStatus: record.scanStatus,
    createdAt: record.createdAt,
  };
}

/**
 * Phase 4 attachment transaction contract:
 * Any Message or Campaign transaction attaching a MediaAsset MUST acquire this
 * `FOR SHARE` row lock inside a tenant-scoped transaction before inserting or updating
 * referencing rows, and hold the lock until commit. This serializes attachment with
 * `MediaRepository.softDeleteMediaAsset` (`FOR UPDATE`).
 */
export async function lockActiveMediaAssetForAttachment(
  tx: Prisma.TransactionClient,
  tenantId: string,
  mediaId: string,
): Promise<{ id: string; mediaType: MediaType; processingStatus: MediaProcessingStatus } | null> {
  const rows = await tx.$queryRaw<
    Array<{ id: string; media_type: MediaType; processing_status: MediaProcessingStatus }>
  >`
    SELECT id, media_type, processing_status
    FROM media_assets
    WHERE id = ${mediaId}::uuid
      AND tenant_id = ${tenantId}::uuid
      AND deleted_at IS NULL
    FOR SHARE
  `;
  const row = rows[0];
  if (!row || row.processing_status !== MediaProcessingStatus.READY) {
    return null;
  }
  return {
    id: row.id,
    mediaType: row.media_type,
    processingStatus: row.processing_status,
  };
}

export class MediaRepository {
  constructor(private readonly db: DatabaseService) {}

  async createMediaAsset(params: {
    tenantId: string;
    userId: string;
    origin: MediaOrigin;
    mediaType: MediaType;
    mimeType: string;
    originalFilename: string;
    storageKey: string;
    fileSize: number;
    checksumSha256: string;
    processingStatus: MediaProcessingStatus;
    scanStatus: MediaScanStatus;
    ip?: string;
  }): Promise<MediaAssetDto> {
    return this.db.withTenantAndUserContext(params.tenantId, params.userId, async (tx) => {
      const created = await tx.mediaAsset.create({
        data: {
          tenantId: params.tenantId,
          origin: params.origin,
          mediaType: params.mediaType,
          mimeType: params.mimeType,
          originalFilename: params.originalFilename,
          storageKey: params.storageKey,
          fileSize: params.fileSize,
          checksumSha256: params.checksumSha256,
          processingStatus: params.processingStatus,
          scanStatus: params.scanStatus,
          uploadedByUserId: params.userId,
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId: params.tenantId,
          actorUserId: params.userId,
          action: 'media.uploaded',
          resourceType: 'media_asset',
          resourceId: created.id,
          ip: params.ip ?? null,
          metadataJson: {
            mediaType: created.mediaType,
            mimeType: created.mimeType,
            fileSize: created.fileSize,
          },
        },
      });

      return toPublicMediaAssetDto(toMediaAssetRecord(created));
    });
  }

  async findActiveMediaAsset(
    tenantId: string,
    userId: string,
    mediaId: string,
    canReadAll = true,
  ): Promise<MediaAssetRecord | null> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const row = await tx.mediaAsset.findFirst({
        where: {
          id: mediaId,
          tenantId,
          deletedAt: null,
        },
      });
      if (!row) {
        return null;
      }
      if (!canReadAll && row.uploadedByUserId !== userId) {
        const permittedMessage = await tx.message.findFirst({
          where: {
            tenantId,
            mediaAssetId: mediaId,
            conversation: { assignedUserId: userId },
          },
          select: { id: true },
        });
        if (!permittedMessage) {
          throw new ForbiddenError('You do not have access to this media asset');
        }
      }
      return toMediaAssetRecord(row);
    });
  }

  async softDeleteMediaAsset(
    tenantId: string,
    userId: string,
    mediaId: string,
    ip?: string,
  ): Promise<{ deleted: true; id: string }> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const lockedRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM media_assets
        WHERE id = ${mediaId}::uuid
          AND tenant_id = ${tenantId}::uuid
          AND deleted_at IS NULL
        FOR UPDATE
      `;

      if (lockedRows.length === 0) {
        throw new NotFoundError('Media asset not found');
      }

      const referencingMessage = await tx.message.findFirst({
        where: { tenantId, mediaAssetId: mediaId },
        select: { id: true },
      });
      if (referencingMessage) {
        throw new ConflictError(
          'Media asset is referenced by existing messages and cannot be deleted',
          'MEDIA_ASSET_IN_USE',
        );
      }

      const referencingCampaign = await tx.campaign.findFirst({
        where: {
          tenantId,
          configJson: {
            path: ['headerMediaAssetId'],
            equals: mediaId,
          },
        },
        select: { id: true },
      });
      if (referencingCampaign) {
        throw new ConflictError(
          'Media asset is referenced by an existing campaign and cannot be deleted',
          'MEDIA_ASSET_IN_USE',
        );
      }

      const updated = await tx.mediaAsset.updateMany({
        where: { id: mediaId, tenantId, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (updated.count !== 1) {
        throw new NotFoundError('Media asset not found');
      }

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId: userId,
          action: 'media.deleted',
          resourceType: 'media_asset',
          resourceId: mediaId,
          ip: ip ?? null,
          metadataJson: {},
        },
      });

      return { deleted: true, id: mediaId };
    });
  }
}
