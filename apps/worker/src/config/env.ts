import { z } from 'zod';
import { validateMediaStorageConfig } from '@whatsapp-saas/shared-utils';

export const workerEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required for worker startup'),
  APP_DATABASE_URL: z.string().min(1, 'APP_DATABASE_URL is required for worker runtime'),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(5),
  WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
  WORKER_TENANT_RATE_MAX_PER_MIN: z.coerce.number().int().min(1).max(10_000).default(60),
  META_GRAPH_API_VERSION: z
    .string()
    .trim()
    .regex(/^v\d+\.\d+$/)
    .default('v26.0'),
  ACCESS_TOKEN_SECRET: z
    .string()
    .min(32)
    .default('dev_only_local_access_token_secret_32_chars_min'),
  META_TOKEN_ENCRYPTION_KEY: z.string().min(32).optional(),
  META_TOKEN_ENCRYPTION_KEY_PREVIOUS: z.string().min(32).optional(),
  META_APP_ID: z.string().trim().optional(),
  META_TEST_ACCESS_TOKEN: z.string().trim().optional(),
  META_TEST_WABA_ID: z.string().trim().optional(),
  MEDIA_STORAGE_PROVIDER: z.enum(['s3', 'minio']).optional(),
  MEDIA_S3_ENDPOINT: z.string().trim().optional(),
  MEDIA_S3_BUCKET: z.string().trim().min(1).default('whatsapp-saas-media-dev'),
  MEDIA_S3_REGION: z.string().trim().min(1).default('us-east-1'),
  MEDIA_S3_ACCESS_KEY_ID: z.string().trim().optional(),
  MEDIA_S3_SECRET_ACCESS_KEY: z.string().trim().optional(),
  MEDIA_S3_FORCE_PATH_STYLE: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  MEDIA_MAX_IMAGE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 1024 * 1024),
  MEDIA_MAX_VIDEO_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(16 * 1024 * 1024),
  MEDIA_MAX_DOCUMENT_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(100 * 1024 * 1024),
  MEDIA_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  MEDIA_MALWARE_SCAN_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

export type WorkerEnv = Omit<
  z.infer<typeof workerEnvSchema>,
  'MEDIA_S3_FORCE_PATH_STYLE' | 'MEDIA_STORAGE_PROVIDER'
> & {
  MEDIA_STORAGE_PROVIDER: 's3' | 'minio';
  mediaS3Endpoint: string | undefined;
  mediaS3ForcePathStyle: boolean;
};

export function parseWorkerEnv(raw: Record<string, string | undefined> = process.env): WorkerEnv {
  const parsed = workerEnvSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid worker environment configuration: ${issues}`);
  }

  const mediaStorageProvider =
    parsed.data.MEDIA_STORAGE_PROVIDER ?? (parsed.data.NODE_ENV === 'production' ? 's3' : 'minio');
  const mediaS3Endpoint =
    parsed.data.MEDIA_S3_ENDPOINT?.trim() ||
    (mediaStorageProvider === 'minio' && parsed.data.NODE_ENV !== 'production'
      ? 'http://localhost:9000'
      : undefined);
  const mediaS3ForcePathStyle =
    parsed.data.MEDIA_S3_FORCE_PATH_STYLE ?? mediaStorageProvider === 'minio';

  validateMediaStorageConfig(
    {
      provider: mediaStorageProvider,
      bucket: parsed.data.MEDIA_S3_BUCKET,
      region: parsed.data.MEDIA_S3_REGION,
      endpoint: mediaS3Endpoint,
      accessKeyId: parsed.data.MEDIA_S3_ACCESS_KEY_ID,
      secretAccessKey: parsed.data.MEDIA_S3_SECRET_ACCESS_KEY,
      forcePathStyle: mediaS3ForcePathStyle,
    },
    {
      requireCredentials: parsed.data.NODE_ENV === 'production' && mediaStorageProvider === 'minio',
    },
  );

  return {
    ...parsed.data,
    MEDIA_STORAGE_PROVIDER: mediaStorageProvider,
    mediaS3Endpoint,
    mediaS3ForcePathStyle,
  };
}
