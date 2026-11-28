import { z } from 'zod';
import { parseCsvList } from '@whatsapp-saas/shared-utils';

export const apiEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  CORS_ALLOWED_ORIGINS: z.string().default('http://localhost:4200'),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(100),
  BODY_LIMIT: z.string().default('1mb'),
  DATABASE_URL: z.string().optional(),
  REDIS_URL: z.string().optional(),
});

export type ApiEnv = z.infer<typeof apiEnvSchema> & {
  corsOrigins: string[];
};

export function parseApiEnv(raw: Record<string, string | undefined> = process.env): ApiEnv {
  const parsed = apiEnvSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid API environment configuration: ${issues}`);
  }

  return {
    ...parsed.data,
    corsOrigins: parseCsvList(parsed.data.CORS_ALLOWED_ORIGINS),
  };
}
