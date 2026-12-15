import { createMediaStorageService, type MediaStorageService } from '@whatsapp-saas/shared-utils';
import type { WorkerEnv } from '../config/env.js';

export type {
  GetMediaObjectResult,
  HeadMediaObjectResult,
  MediaStorageConfig,
  MediaStorageProvider,
  MediaStorageService,
  PutMediaObjectInput,
  PutMediaObjectResult,
} from '@whatsapp-saas/shared-utils';
export {
  createMediaStorageService,
  generateMediaStorageKey,
  S3MediaStorageService,
  sanitizeMediaFilename,
  validateMediaStorageConfig,
} from '@whatsapp-saas/shared-utils';

export function createWorkerMediaStorageService(env: WorkerEnv): MediaStorageService {
  return createMediaStorageService({
    provider: env.MEDIA_STORAGE_PROVIDER,
    bucket: env.MEDIA_S3_BUCKET,
    region: env.MEDIA_S3_REGION,
    endpoint: env.mediaS3Endpoint,
    accessKeyId: env.MEDIA_S3_ACCESS_KEY_ID,
    secretAccessKey: env.MEDIA_S3_SECRET_ACCESS_KEY,
    forcePathStyle: env.mediaS3ForcePathStyle,
  });
}
