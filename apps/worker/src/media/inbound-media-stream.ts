import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import { fileTypeFromBuffer } from 'file-type';
import { MediaType } from '@whatsapp-saas/database';
import { WorkerMetaSendError } from '../meta/meta-sender.js';
import {
  generateMediaStorageKey,
  sanitizeMediaFilename,
  type MediaStorageService,
} from './media-storage.service.js';

const HEADER_PEEK_BYTES = 4100;

export interface InboundMediaTypeSpec {
  mediaType: MediaType;
  allowedMimes: ReadonlySet<string>;
  defaultExtensionByMime: Readonly<Record<string, string>>;
  allowedExtensionsByMime: Readonly<Record<string, readonly string[]>>;
  maxBytes: number;
}

export interface InboundMediaLimits {
  maxImageBytes: number;
  maxDocumentBytes: number;
  maxVideoBytes: number;
}

export function getInboundMediaSpec(
  mediaType: MediaType,
  limits: InboundMediaLimits,
): InboundMediaTypeSpec {
  switch (mediaType) {
    case MediaType.IMAGE:
      return {
        mediaType,
        allowedMimes: new Set(['image/jpeg', 'image/png']),
        defaultExtensionByMime: {
          'image/jpeg': 'jpg',
          'image/png': 'png',
        },
        allowedExtensionsByMime: {
          'image/jpeg': ['jpg', 'jpeg'],
          'image/png': ['png'],
        },
        maxBytes: limits.maxImageBytes,
      };
    case MediaType.DOCUMENT:
      return {
        mediaType,
        allowedMimes: new Set(['application/pdf']),
        defaultExtensionByMime: {
          'application/pdf': 'pdf',
        },
        allowedExtensionsByMime: {
          'application/pdf': ['pdf'],
        },
        maxBytes: limits.maxDocumentBytes,
      };
    case MediaType.VIDEO:
      return {
        mediaType,
        allowedMimes: new Set(['video/mp4', 'video/3gpp']),
        defaultExtensionByMime: {
          'video/mp4': 'mp4',
          'video/3gpp': '3gp',
        },
        allowedExtensionsByMime: {
          'video/mp4': ['mp4'],
          'video/3gpp': ['3gp', '3gpp'],
        },
        maxBytes: limits.maxVideoBytes,
      };
  }
}

export interface StreamedInboundMediaResult {
  storageKey: string;
  mimeType: string;
  extension: string;
  originalFilename: string;
  fileSize: number;
  checksumSha256: string;
}

function safeDestroyStream(stream: Readable | null | undefined): void {
  if (!stream) return;
  try {
    if (!stream.destroyed) {
      stream.destroy();
    }
  } catch {
    // Never mask primary streaming/validation errors with teardown failures.
  }
}

/**
 * Streams an inbound media download through magic-byte detection, bounded size
 * enforcement, and incremental SHA-256 hashing directly into private object
 * storage without buffering the full file in memory.
 */
export async function validateAndStreamInboundMediaToStorage(params: {
  tenantId: string;
  mediaType: MediaType;
  sourceStream: Readable;
  storage: MediaStorageService;
  limits: InboundMediaLimits;
  contentLength?: number;
  expectedMetaMime?: string;
  expectedSha256?: string;
  originalFilename?: string | null;
}): Promise<StreamedInboundMediaResult> {
  const spec = getInboundMediaSpec(params.mediaType, params.limits);

  if (
    typeof params.contentLength === 'number' &&
    Number.isFinite(params.contentLength) &&
    params.contentLength > spec.maxBytes
  ) {
    safeDestroyStream(params.sourceStream);
    throw new WorkerMetaSendError(
      'MEDIA_FILE_TOO_LARGE',
      `Inbound ${params.mediaType} exceeds maximum allowed size of ${spec.maxBytes} bytes`,
      'PERMANENT',
    );
  }

  const iterator = params.sourceStream[Symbol.asyncIterator]();
  const headerChunks: Buffer[] = [];
  let headerBytes = 0;
  let totalBytes = 0;
  let eofReached = false;

  try {
    while (headerBytes < HEADER_PEEK_BYTES) {
      const next = await iterator.next();
      if (next.done) {
        eofReached = true;
        break;
      }
      const buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value as Uint8Array);
      if (buf.length === 0) continue;

      totalBytes += buf.length;
      if (totalBytes > spec.maxBytes) {
        throw new WorkerMetaSendError(
          'MEDIA_FILE_TOO_LARGE',
          `Inbound ${params.mediaType} exceeds maximum allowed size of ${spec.maxBytes} bytes`,
          'PERMANENT',
        );
      }

      headerChunks.push(buf);
      headerBytes += buf.length;
    }

    if (totalBytes === 0) {
      throw new WorkerMetaSendError(
        'EMPTY_MEDIA_FILE',
        'Downloaded media file is empty',
        'PERMANENT',
      );
    }

    const headerBuffer = Buffer.concat(headerChunks);
    const detected = await fileTypeFromBuffer(headerBuffer);
    if (!detected) {
      throw new WorkerMetaSendError(
        'UNSUPPORTED_MEDIA_SIGNATURE',
        'Unable to verify supported file signature for inbound media',
        'PERMANENT',
      );
    }

    const detectedMime = detected.mime.toLowerCase();
    if (!spec.allowedMimes.has(detectedMime)) {
      throw new WorkerMetaSendError(
        'MEDIA_TYPE_MISMATCH',
        `Detected media MIME ${detectedMime} is not allowed for ${params.mediaType}`,
        'PERMANENT',
      );
    }

    if (params.expectedMetaMime) {
      const normalizedMetaMime = params.expectedMetaMime.split(';')[0]!.trim().toLowerCase();
      if (normalizedMetaMime !== detectedMime) {
        throw new WorkerMetaSendError(
          'MEDIA_MIME_MISMATCH',
          `Meta metadata MIME ${normalizedMetaMime} does not match detected ${detectedMime}`,
          'PERMANENT',
        );
      }
    }

    const extension = spec.defaultExtensionByMime[detectedMime] ?? detected.ext;
    const rawExt = params.originalFilename
      ? extname(params.originalFilename).replace(/^\./, '').toLowerCase()
      : '';
    const allowedExts = spec.allowedExtensionsByMime[detectedMime] ?? [extension];
    const safeExt = rawExt && allowedExts.includes(rawExt) ? rawExt : extension;
    const sanitizedFilename = sanitizeMediaFilename(
      params.originalFilename ?? `inbound-${params.mediaType.toLowerCase()}.${safeExt}`,
      `inbound-${params.mediaType.toLowerCase()}.${safeExt}`,
    );

    const storageKey = generateMediaStorageKey({
      tenantId: params.tenantId,
      mediaType: params.mediaType,
      extension: safeExt,
    });

    const hash = createHash('sha256');
    hash.update(headerBuffer);

    async function* generateValidatedChunks(): AsyncGenerator<Buffer> {
      yield headerBuffer;
      if (eofReached) return;

      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        const buf = Buffer.isBuffer(next.value)
          ? next.value
          : Buffer.from(next.value as Uint8Array);
        if (buf.length === 0) continue;

        totalBytes += buf.length;
        if (totalBytes > spec.maxBytes) {
          throw new WorkerMetaSendError(
            'MEDIA_FILE_TOO_LARGE',
            `Inbound ${params.mediaType} exceeds maximum allowed size of ${spec.maxBytes} bytes`,
            'PERMANENT',
          );
        }
        hash.update(buf);
        yield buf;
      }
    }

    const uploadStream = Readable.from(generateValidatedChunks());
    let uploaded = false;
    try {
      await params.storage.putObject({
        key: storageKey,
        body: uploadStream,
        contentType: detectedMime,
        contentLength: eofReached ? totalBytes : undefined,
      });
      uploaded = true;
    } finally {
      safeDestroyStream(uploadStream);
    }

    if (
      typeof params.contentLength === 'number' &&
      Number.isFinite(params.contentLength) &&
      totalBytes !== params.contentLength
    ) {
      if (uploaded) {
        await params.storage.deleteObject(storageKey).catch(() => {});
      }
      throw new WorkerMetaSendError(
        'MEDIA_CONTENT_LENGTH_MISMATCH',
        `Downloaded media size (${totalBytes}) does not match declared Content-Length (${params.contentLength})`,
        'PERMANENT',
      );
    }

    const checksumSha256 = hash.digest('hex');
    if (params.expectedSha256 && checksumSha256 !== params.expectedSha256.trim().toLowerCase()) {
      if (uploaded) {
        await params.storage.deleteObject(storageKey).catch(() => {});
      }
      throw new WorkerMetaSendError(
        'MEDIA_CHECKSUM_MISMATCH',
        'Downloaded media SHA-256 checksum does not match Meta metadata',
        'PERMANENT',
      );
    }

    return {
      storageKey,
      mimeType: detectedMime,
      extension: safeExt,
      originalFilename: sanitizedFilename,
      fileSize: totalBytes,
      checksumSha256,
    };
  } finally {
    safeDestroyStream(params.sourceStream);
  }
}
