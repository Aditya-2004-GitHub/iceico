import { z } from 'zod';
import { parseCsvList } from '@whatsapp-saas/shared-utils';

export const apiEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: z.string().trim().optional(),
  CORS_ALLOWED_ORIGINS: z.string().default('http://localhost:4200'),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(100),
  MESSAGE_RATE_LIMIT_MAX_PER_MIN: z.coerce.number().int().min(1).max(10_000).default(60),
  BODY_LIMIT: z.string().default('1mb'),
  APP_DATABASE_URL: z.string().min(1, 'APP_DATABASE_URL is required for API runtime'),
  AUTH_DATABASE_URL: z.string().min(1, 'AUTH_DATABASE_URL is required for global auth audits'),
  PLATFORM_ADMIN_DATABASE_URL: z
    .string()
    .min(1, 'PLATFORM_ADMIN_DATABASE_URL is required for platform admin operations'),
  INGEST_DATABASE_URL: z
    .string()
    .min(1, 'INGEST_DATABASE_URL is required for durable webhook ingestion'),
  REDIS_URL: z.string().optional(),
  ACCESS_TOKEN_SECRET: z
    .string()
    .min(32)
    .default('dev_only_local_access_token_secret_32_chars_min'),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  COOKIE_SAME_SITE: z.enum(['strict', 'lax', 'none']).default('lax'),
  EMAIL_VERIFICATION_TTL_MINUTES: z.coerce.number().int().min(5).max(10_080).default(1440),
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
  AUTH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  AUTH_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(20),
  META_APP_ID: z.string().trim().optional(),
  META_APP_SECRET: z.string().trim().optional(),
  META_EMBEDDED_SIGNUP_CONFIG_ID: z.string().trim().optional(),
  META_CONFIG_ID: z.string().trim().optional(),
  META_GRAPH_API_VERSION: z
    .string()
    .trim()
    .regex(/^v\d+\.\d+$/, 'META_GRAPH_API_VERSION must match v<major>.<minor> (e.g. v26.0)')
    .default('v26.0'),
  META_EMBEDDED_SIGNUP_VERSION: z
    .string()
    .trim()
    .regex(/^v\d+$/, 'META_EMBEDDED_SIGNUP_VERSION must match v<major> (e.g. v4)')
    .default('v4'),
  META_WEBHOOK_VERIFY_TOKEN: z.string().trim().optional(),
  META_OAUTH_REDIRECT_URI: z.string().url().optional(),
  META_TOKEN_ENCRYPTION_KEY: z.string().min(32).optional(),
  META_TOKEN_ENCRYPTION_KEY_PREVIOUS: z.string().min(32).optional(),
  META_TEST_ACCESS_TOKEN: z.string().trim().optional(),
  META_TEST_WABA_ID: z.string().trim().optional(),
  META_TEST_PHONE_NUMBER_ID: z.string().trim().optional(),
  META_TEST_RECIPIENT_PHONE: z.string().trim().optional(),
  META_TEST_TEMPLATE_NAME: z.string().trim().optional(),
  META_TEST_TEMPLATE_LANGUAGE: z.string().trim().optional(),
});

export type ApiEnv = Omit<z.infer<typeof apiEnvSchema>, 'COOKIE_SECURE'> & {
  corsOrigins: string[];
  cookieSecure: boolean;
};

export function resolveTrustProxySetting(
  nodeEnv: ApiEnv['NODE_ENV'],
  rawTrustProxy?: string,
): boolean | number | string | string[] {
  const val = rawTrustProxy?.trim();
  if (!val) {
    // Local dev (e.g. ngrok) and test runners connect over loopback; production fails closed unless configured.
    return nodeEnv === 'development' || nodeEnv === 'test' ? 'loopback' : false;
  }
  const lower = val.toLowerCase();
  if (lower === 'true' || val === '*') {
    throw new Error(
      'TRUST_PROXY=true or * is unsafe; specify "loopback", a hop count (e.g. 1), or explicit proxy IP/CIDR',
    );
  }
  if (lower === 'false' || val === '0') {
    return false;
  }
  if (/^\d+$/.test(val)) {
    return Number(val);
  }
  if (val.includes(',')) {
    return val
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  return val;
}

export function parseApiEnv(raw: Record<string, string | undefined> = process.env): ApiEnv {
  const parsed = apiEnvSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid API environment configuration: ${issues}`);
  }

  if (
    parsed.data.NODE_ENV === 'production' &&
    parsed.data.ACCESS_TOKEN_SECRET === 'dev_only_local_access_token_secret_32_chars_min'
  ) {
    throw new Error('ACCESS_TOKEN_SECRET must be explicitly configured in production');
  }

  if (
    parsed.data.NODE_ENV === 'production' &&
    Boolean(
      parsed.data.META_APP_ID ||
      parsed.data.META_APP_SECRET ||
      parsed.data.META_EMBEDDED_SIGNUP_CONFIG_ID ||
      parsed.data.META_CONFIG_ID,
    ) &&
    !parsed.data.META_TOKEN_ENCRYPTION_KEY
  ) {
    throw new Error(
      'META_TOKEN_ENCRYPTION_KEY must be explicitly configured in production when Meta integration is enabled',
    );
  }

  const cookieSecure =
    parsed.data.COOKIE_SECURE !== undefined
      ? parsed.data.COOKIE_SECURE
      : parsed.data.NODE_ENV === 'production';

  resolveTrustProxySetting(parsed.data.NODE_ENV, parsed.data.TRUST_PROXY);

  return {
    ...parsed.data,
    corsOrigins: parseCsvList(parsed.data.CORS_ALLOWED_ORIGINS),
    cookieSecure,
  };
}
