import { createReadStream, type ReadStream } from 'node:fs';
import type { Readable } from 'node:stream';
import {
  MediaOrigin,
  MediaProcessingStatus,
  MediaScanStatus,
  MediaType,
} from '@whatsapp-saas/database';
import { generateMediaStorageKey, type MediaStorageService } from '@whatsapp-saas/shared-utils';
import type { ApiEnv } from '../../config/env.js';
import type { AppLogger } from '../../common/logger/logger.js';
import { AppError, NotFoundError } from '../../common/errors/app-error.js';
import type { MediaAssetDto } from './media.schema.js';
import type { MediaRepository } from './media.repository.js';
import { validateUploadedMediaFile } from './media.validation.js';
import { cleanupTempFile } from './media.upload.middleware.js';

export type ParsedByteRange =
  | {
      valid: true;
      start: number;
      end: number;
      normalizedRange: string;
      contentLength: number;
      contentRange: string;
    }
  | {
      valid: false;
    };

export function parseHttpByteRange(rangeHeader: string, totalSize: number): ParsedByteRange {
  if (!Number.isInteger(totalSize) || totalSize <= 0) {
    return { valid: false };
  }

  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/.exec(trimmed);
  if (!match) {
    return { valid: false };
  }

  const startStr = match[1] ?? '';
  const endStr = match[2] ?? '';
  if (!startStr && !endStr) {
    return { valid: false };
  }

  let start: number;
  let end: number;

  if (!startStr) {
    const suffixLength = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return { valid: false };
    }
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = endStr ? Math.min(Number.parseInt(endStr, 10), totalSize - 1) : totalSize - 1;
  }

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start ||
    end >= totalSize
  ) {
    return { valid: false };
  }

  return {
    valid: true,
    start,
    end,
    normalizedRange: `bytes=${start}-${end}`,
    contentLength: end - start + 1,
    contentRange: `bytes ${start}-${end}/${totalSize}`,
  };
}

export type MediaContentResult =
  | {
      kind: 'range_not_satisfiable';
      totalSize: number;
    }
  | {
      kind: 'stream';
      statusCode: 200 | 206;
      stream: Readable;
      mediaType: MediaType;
      mimeType: string;
      originalFilename: string | null;
      contentLength: number;
      contentRange?: string;
    };

function closeReadStreamSafely(stream: ReadStream): Promise<void> {
  // Prevent unhandled 'error' events if an in-flight fs.open/read rejects during teardown
  stream.on('error', () => {});

  if (stream.closed) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    const onClose = () => {
      stream.off('close', onClose);
      resolve();
    };
    stream.once('close', onClose);

    if (!stream.destroyed) {
      stream.destroy();
    }

    if (stream.closed) {
      stream.off('close', onClose);
      resolve();
    }
  });
}

function isStorageNotFoundError(error: unknown): boolean {
  const err = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return (
    err?.name === 'NoSuchKey' || err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404
  );
}

export class MediaService {
  constructor(
    private readonly repository: MediaRepository,
    private readonly storage: MediaStorageService,
    private readonly env: ApiEnv,
    private readonly logger?: AppLogger,
  ) {}

  async uploadMedia(params: {
    tenantId: string;
    userId: string;
    requestedMediaType: MediaType;
    file: Express.Multer.File;
    ip?: string;
  }): Promise<MediaAssetDto> {
    const tempFilePath = params.file.path;

    try {
      const validated = await validateUploadedMediaFile({
        tempFilePath,
        fileSize: params.file.size,
        originalFilename: params.file.originalname,
        declaredMimeType: params.file.mimetype,
        requestedMediaType: params.requestedMediaType,
        env: this.env,
      });

      const storageKey = generateMediaStorageKey({
        tenantId: params.tenantId,
        mediaType: validated.mediaType,
        extension: validated.extension,
      });

      const fileStream = createReadStream(tempFilePath);
      try {
        await this.storage.putObject({
          key: storageKey,
          body: fileStream,
          contentType: validated.mimeType,
          contentLength: validated.fileSize,
        });
      } catch (err) {
        this.logger?.error(
          {
            tenantId: params.tenantId,
            mediaType: validated.mediaType,
            errName: err instanceof Error ? err.name : 'UnknownError',
          },
          'Failed to upload media object to storage',
        );
        throw new AppError(503, 'MEDIA_STORAGE_UNAVAILABLE', 'Unable to store media file');
      } finally {
        await closeReadStreamSafely(fileStream);
      }

      const scanStatus = this.env.MEDIA_MALWARE_SCAN_ENABLED
        ? MediaScanStatus.PENDING
        : MediaScanStatus.SKIPPED;

      try {
        return await this.repository.createMediaAsset({
          tenantId: params.tenantId,
          userId: params.userId,
          origin: MediaOrigin.USER_UPLOAD,
          mediaType: validated.mediaType,
          mimeType: validated.mimeType,
          originalFilename: validated.originalFilename,
          storageKey,
          fileSize: validated.fileSize,
          checksumSha256: validated.checksumSha256,
          processingStatus: MediaProcessingStatus.READY,
          scanStatus,
          ip: params.ip,
        });
      } catch (dbErr) {
        try {
          await this.storage.deleteObject(storageKey);
        } catch (cleanupErr) {
          this.logger?.error(
            {
              tenantId: params.tenantId,
              storageKey,
              errName: cleanupErr instanceof Error ? cleanupErr.name : 'UnknownError',
            },
            'Failed to clean up orphaned media object after database error',
          );
        }
        throw dbErr;
      }
    } finally {
      await cleanupTempFile(tempFilePath);
    }
  }

  async getMediaMetadata(
    tenantId: string,
    userId: string,
    mediaId: string,
    canReadAll = true,
  ): Promise<MediaAssetDto> {
    const asset = await this.repository.findActiveMediaAsset(tenantId, userId, mediaId, canReadAll);
    if (!asset) {
      throw new NotFoundError('Media asset not found');
    }
    return {
      id: asset.id,
      mediaType: asset.mediaType,
      origin: asset.origin,
      mimeType: asset.mimeType,
      originalFilename: asset.originalFilename,
      fileSize: asset.fileSize,
      checksumSha256: asset.checksumSha256,
      processingStatus: asset.processingStatus,
      scanStatus: asset.scanStatus,
      createdAt: asset.createdAt,
    };
  }

  async getMediaContent(
    tenantId: string,
    userId: string,
    mediaId: string,
    rangeHeader?: string,
    canReadAll = true,
  ): Promise<MediaContentResult> {
    const asset = await this.repository.findActiveMediaAsset(tenantId, userId, mediaId, canReadAll);
    if (!asset) {
      throw new NotFoundError('Media asset not found');
    }

    if (asset.processingStatus !== MediaProcessingStatus.READY) {
      throw new AppError(409, 'MEDIA_NOT_READY', 'Media asset is not ready for download');
    }
    if (asset.scanStatus === MediaScanStatus.INFECTED) {
      throw new AppError(403, 'MEDIA_BLOCKED', 'Media asset failed security scanning');
    }
    if (this.env.MEDIA_MALWARE_SCAN_ENABLED && asset.scanStatus !== MediaScanStatus.CLEAN) {
      if (asset.scanStatus === MediaScanStatus.PENDING) {
        throw new AppError(409, 'MEDIA_SCAN_PENDING', 'Media asset is pending security scanning');
      }
      throw new AppError(403, 'MEDIA_SCAN_REQUIRED', 'Media asset has not been security scanned');
    }

    let parsedRange: ParsedByteRange | null = null;
    if (rangeHeader !== undefined && rangeHeader.trim().length > 0) {
      parsedRange = parseHttpByteRange(rangeHeader, asset.fileSize);
      if (!parsedRange.valid) {
        return {
          kind: 'range_not_satisfiable',
          totalSize: asset.fileSize,
        };
      }
    }

    try {
      const obj = await this.storage.getObjectStream(
        asset.storageKey,
        parsedRange?.valid ? parsedRange.normalizedRange : undefined,
      );

      if (parsedRange?.valid) {
        return {
          kind: 'stream',
          statusCode: 206,
          stream: obj.stream,
          mediaType: asset.mediaType,
          mimeType: asset.mimeType,
          originalFilename: asset.originalFilename,
          contentLength: obj.contentLength ?? parsedRange.contentLength,
          contentRange: obj.contentRange ?? parsedRange.contentRange,
        };
      }

      return {
        kind: 'stream',
        statusCode: 200,
        stream: obj.stream,
        mediaType: asset.mediaType,
        mimeType: asset.mimeType,
        originalFilename: asset.originalFilename,
        contentLength: obj.contentLength ?? asset.fileSize,
      };
    } catch (err) {
      if (isStorageNotFoundError(err)) {
        throw new NotFoundError('Media content not found');
      }
      this.logger?.error(
        {
          tenantId,
          mediaId,
          errName: err instanceof Error ? err.name : 'UnknownError',
        },
        'Failed to stream media content from storage',
      );
      throw new AppError(503, 'MEDIA_STORAGE_UNAVAILABLE', 'Unable to stream media content');
    }
  }

  async deleteMedia(
    tenantId: string,
    userId: string,
    mediaId: string,
    ip?: string,
  ): Promise<{ deleted: true; id: string }> {
    return this.repository.softDeleteMediaAsset(tenantId, userId, mediaId, ip);
  }
}
