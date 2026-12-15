import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { extname } from 'node:path';
import { fileTypeFromFile } from 'file-type';
import { MediaType } from '@whatsapp-saas/database';
import { sanitizeMediaFilename } from '@whatsapp-saas/shared-utils';
import type { ApiEnv } from '../../config/env.js';
import { AppError } from '../../common/errors/app-error.js';

export interface AllowedMediaSpec {
  mediaType: MediaType;
  allowedMimes: ReadonlySet<string>;
  allowedExtensionsByMime: Readonly<Record<string, readonly string[]>>;
  maxBytes: number;
}

export function getAllowedMediaSpec(mediaType: MediaType, env: ApiEnv): AllowedMediaSpec {
  switch (mediaType) {
    case MediaType.IMAGE:
      return {
        mediaType,
        allowedMimes: new Set(['image/jpeg', 'image/png']),
        allowedExtensionsByMime: {
          'image/jpeg': ['jpg', 'jpeg'],
          'image/png': ['png'],
        },
        maxBytes: env.MEDIA_MAX_IMAGE_BYTES,
      };
    case MediaType.DOCUMENT:
      return {
        mediaType,
        allowedMimes: new Set(['application/pdf']),
        allowedExtensionsByMime: {
          'application/pdf': ['pdf'],
        },
        maxBytes: env.MEDIA_MAX_DOCUMENT_BYTES,
      };
    case MediaType.VIDEO:
      return {
        mediaType,
        allowedMimes: new Set(['video/mp4', 'video/3gpp']),
        allowedExtensionsByMime: {
          'video/mp4': ['mp4'],
          'video/3gpp': ['3gp', '3gpp'],
        },
        maxBytes: env.MEDIA_MAX_VIDEO_BYTES,
      };
  }
}

const ALL_SUPPORTED_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'application/pdf',
  'video/mp4',
  'video/3gpp',
]);

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export interface ValidatedMediaFile {
  mediaType: MediaType;
  mimeType: string;
  extension: string;
  originalFilename: string;
  fileSize: number;
  checksumSha256: string;
}

export async function validateUploadedMediaFile(params: {
  tempFilePath: string;
  fileSize: number;
  originalFilename: string;
  declaredMimeType: string;
  requestedMediaType: MediaType;
  env: ApiEnv;
}): Promise<ValidatedMediaFile> {
  const { tempFilePath, fileSize, originalFilename, declaredMimeType, requestedMediaType, env } =
    params;

  if (!Number.isFinite(fileSize) || fileSize <= 0) {
    throw new AppError(400, 'EMPTY_MEDIA_FILE', 'Uploaded media file cannot be empty');
  }

  const spec = getAllowedMediaSpec(requestedMediaType, env);
  if (fileSize > spec.maxBytes) {
    throw new AppError(
      413,
      'MEDIA_FILE_TOO_LARGE',
      `Uploaded ${requestedMediaType} exceeds maximum allowed size of ${spec.maxBytes} bytes`,
    );
  }

  const detected = await fileTypeFromFile(tempFilePath);
  if (!detected || !ALL_SUPPORTED_MIMES.has(detected.mime)) {
    throw new AppError(
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Unsupported or unrecognized file signature. Allowed types: JPEG, PNG, PDF, MP4, 3GPP',
    );
  }

  if (!spec.allowedMimes.has(detected.mime)) {
    throw new AppError(
      422,
      'MEDIA_TYPE_MISMATCH',
      `Detected file type ${detected.mime} does not match requested mediaType ${requestedMediaType}`,
    );
  }

  const normalizedDeclared = declaredMimeType.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  if (
    normalizedDeclared &&
    normalizedDeclared !== 'application/octet-stream' &&
    normalizedDeclared !== detected.mime
  ) {
    throw new AppError(
      415,
      'MIME_SPOOFING_DETECTED',
      'Declared Content-Type does not match actual file signature',
    );
  }

  const rawExt = extname(originalFilename).replace(/^\./, '').toLowerCase();
  const allowedExts = spec.allowedExtensionsByMime[detected.mime] ?? [];
  if (!rawExt || !allowedExts.includes(rawExt)) {
    throw new AppError(
      422,
      'MEDIA_EXTENSION_MISMATCH',
      `File extension ".${rawExt || 'none'}" does not match detected type ${detected.mime}`,
    );
  }

  const checksumSha256 = await computeFileSha256(tempFilePath);
  const sanitizedFilename = sanitizeMediaFilename(originalFilename, allowedExts[0] ?? detected.ext);

  return {
    mediaType: requestedMediaType,
    mimeType: detected.mime,
    extension: rawExt,
    originalFilename: sanitizedFilename,
    fileSize,
    checksumSha256,
  };
}
