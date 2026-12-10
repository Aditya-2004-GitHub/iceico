import { z } from 'zod';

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
});

export type WorkerEnv = z.infer<typeof workerEnvSchema>;

export function parseWorkerEnv(raw: Record<string, string | undefined> = process.env): WorkerEnv {
  const parsed = workerEnvSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid worker environment configuration: ${issues}`);
  }
  return parsed.data;
}
