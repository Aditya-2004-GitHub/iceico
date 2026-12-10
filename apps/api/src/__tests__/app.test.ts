import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { createLogger } from '../common/logger/logger.js';
import { parseApiEnv, resolveTrustProxySetting } from '../config/env.js';
import { AppError } from '../common/errors/app-error.js';

const baseEnv = parseApiEnv({
  NODE_ENV: 'test',
  API_PORT: '4000',
  LOG_LEVEL: 'silent',
  CORS_ALLOWED_ORIGINS: 'http://localhost:4200',
  APP_DATABASE_URL: 'postgresql://app_user:test@localhost:5433/test',
  AUTH_DATABASE_URL: 'postgresql://auth_system_user:test@localhost:5433/test',
  PLATFORM_ADMIN_DATABASE_URL: 'postgresql://platform_admin_user:test@localhost:5433/test',
  INGEST_DATABASE_URL: 'postgresql://webhook_ingest_user:test@localhost:5433/test',
});

const silentLogger = createLogger('silent', 'api-test');

describe('API Foundation', () => {
  it('returns API metadata on GET /api/v1', async () => {
    const app = createApp({ env: baseEnv, logger: silentLogger });
    const response = await request(app).get('/api/v1');

    expect(response.status).toBe(200);
    expect(response.headers['x-request-id']).toBeTruthy();
    expect(response.body.success).toBe(true);
    expect(response.body.data.status).toBe('running');
  });

  it('returns process health on GET /api/v1/health', async () => {
    const app = createApp({ env: baseEnv, logger: silentLogger });
    const response = await request(app).get('/api/v1/health');

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data.status).toBe('ok');
    expect(response.body.data.environment).toBe('test');
  });

  it('returns 503 not_ready when dependencies are not configured or down', async () => {
    const app = createApp({ env: baseEnv, logger: silentLogger });
    const response = await request(app).get('/api/v1/ready');

    expect(response.status).toBe(503);
    expect(response.body.success).toBe(true);
    expect(response.body.data.status).toBe('not_ready');
    expect(response.body.data.dependencies.postgres.status).toBe('down');
    expect(response.body.data.dependencies.redis.status).toBe('not_configured');
  });

  it('returns 200 ready when both postgres and redis report up', async () => {
    const app = createApp({
      env: baseEnv,
      logger: silentLogger,
      readinessChecker: {
        checkPostgres: async () => ({ status: 'up', latencyMs: 2 }),
        checkRedis: async () => ({ status: 'up', latencyMs: 1 }),
      },
    });
    const response = await request(app).get('/api/v1/ready');

    expect(response.status).toBe(200);
    expect(response.body.data.status).toBe('ready');
  });

  it('returns normalized 404 error for unknown routes', async () => {
    const app = createApp({ env: baseEnv, logger: silentLogger });
    const response = await request(app).get('/api/v1/does-not-exist');

    expect(response.status).toBe(404);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe('NOT_FOUND');
    expect(response.body.meta.requestId).toBeTruthy();
  });

  it('handles AppError and validates environment configuration', async () => {
    const prodEnv = parseApiEnv({
      NODE_ENV: 'production',
      LOG_LEVEL: 'silent',
      ACCESS_TOKEN_SECRET: 'prod_test_secret_that_is_at_least_32_characters',
      APP_DATABASE_URL: 'postgresql://app_user:test@localhost:5433/test',
      AUTH_DATABASE_URL: 'postgresql://auth_system_user:test@localhost:5433/test',
      PLATFORM_ADMIN_DATABASE_URL: 'postgresql://platform_admin_user:test@localhost:5433/test',
      INGEST_DATABASE_URL: 'postgresql://webhook_ingest_user:test@localhost:5433/test',
    });
    expect(prodEnv.NODE_ENV).toBe('production');
    expect(prodEnv.cookieSecure).toBe(true);

    expect(() =>
      parseApiEnv({
        NODE_ENV: 'production',
        APP_DATABASE_URL: 'postgresql://app_user:test@localhost:5433/test',
        AUTH_DATABASE_URL: 'postgresql://auth_system_user:test@localhost:5433/test',
        PLATFORM_ADMIN_DATABASE_URL: 'postgresql://platform_admin_user:test@localhost:5433/test',
        INGEST_DATABASE_URL: 'postgresql://webhook_ingest_user:test@localhost:5433/test',
      }),
    ).toThrow('ACCESS_TOKEN_SECRET must be explicitly configured in production');

    expect(() =>
      parseApiEnv({
        NODE_ENV: 'test',
        AUTH_DATABASE_URL: 'postgresql://auth_system_user:test@localhost:5433/test',
        PLATFORM_ADMIN_DATABASE_URL: 'postgresql://platform_admin_user:test@localhost:5433/test',
      }),
    ).toThrow('Invalid API environment configuration');

    expect(() =>
      parseApiEnv({
        NODE_ENV: 'test',
        APP_DATABASE_URL: 'postgresql://app_user:test@localhost:5433/test',
        PLATFORM_ADMIN_DATABASE_URL: 'postgresql://platform_admin_user:test@localhost:5433/test',
      }),
    ).toThrow('Invalid API environment configuration');

    expect(() =>
      parseApiEnv({
        NODE_ENV: 'test',
        APP_DATABASE_URL: 'postgresql://app_user:test@localhost:5433/test',
        AUTH_DATABASE_URL: 'postgresql://auth_system_user:test@localhost:5433/test',
      }),
    ).toThrow('Invalid API environment configuration');

    const err = new AppError(422, 'UNPROCESSABLE', 'Invalid state');
    expect(err.statusCode).toBe(422);
    expect(err.code).toBe('UNPROCESSABLE');

    expect(() => parseApiEnv({ API_PORT: 'not-a-number' })).toThrow(
      'Invalid API environment configuration',
    );
  });

  it('logs structured JSON with requestId and redacts sensitive fields', async () => {
    const chunks: string[] = [];
    const stream = new PassThrough();
    stream.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    const testLogger = createLogger('info', 'api-log-test', stream);
    const app = createApp({ env: baseEnv, logger: testLogger });

    await request(app)
      .get('/api/v1/health')
      .set('Authorization', 'Bearer super-secret-jwt')
      .set('Cookie', 'session=super-secret-cookie');

    testLogger.info({
      password: 'plain-password',
      token: 'secret-token',
      req: { headers: { authorization: 'Bearer abc', cookie: 'sid=123' } },
    });

    const combined = chunks.join('');
    expect(combined).not.toContain('super-secret-jwt');
    expect(combined).not.toContain('super-secret-cookie');
    expect(combined).not.toContain('plain-password');
    expect(combined).not.toContain('secret-token');

    const lines = combined
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines[0]?.['requestId']).toBeTruthy();
    expect(lines[0]?.['msg']).toBe('HTTP request completed');
  });

  it('configures trust proxy safely for loopback dev (ngrok) and explicit production proxies, blocking X-Forwarded-For spoofing', async () => {
    expect(resolveTrustProxySetting('development')).toBe('loopback');
    expect(resolveTrustProxySetting('test')).toBe('loopback');
    expect(resolveTrustProxySetting('production')).toBe(false);
    expect(resolveTrustProxySetting('production', '1')).toBe(1);
    expect(resolveTrustProxySetting('production', '10.0.0.0/8')).toBe('10.0.0.0/8');
    expect(resolveTrustProxySetting('production', '10.0.0.1, 10.0.0.2')).toEqual([
      '10.0.0.1',
      '10.0.0.2',
    ]);
    expect(resolveTrustProxySetting('production', 'false')).toBe(false);
    expect(() => resolveTrustProxySetting('production', 'true')).toThrow('TRUST_PROXY=true');
    expect(() => resolveTrustProxySetting('production', '*')).toThrow('TRUST_PROXY=true');

    // 1. Development/test loopback proxy (ngrok) trusts X-Forwarded-For from 127.0.0.1 without ERR_ERL_UNEXPECTED_X_FORWARDED_FOR
    const errorChunks: string[] = [];
    const origConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      errorChunks.push(args.map(String).join(' '));
    };
    try {
      const testLogger = createLogger('silent', 'api-trust-proxy-test');
      const devApp = createApp({
        env: { ...baseEnv, NODE_ENV: 'development', RATE_LIMIT_MAX_REQUESTS: 2 },
        logger: testLogger,
      });

      const r1 = await request(devApp).get('/api/v1/health').set('X-Forwarded-For', '203.0.113.10');
      const r2 = await request(devApp).get('/api/v1/health').set('X-Forwarded-For', '203.0.113.10');
      const r3 = await request(devApp).get('/api/v1/health').set('X-Forwarded-For', '203.0.113.10');
      const rOtherIp = await request(devApp)
        .get('/api/v1/health')
        .set('X-Forwarded-For', '203.0.113.11');

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
      expect(rOtherIp.status).toBe(200);
      expect(errorChunks.join('\n')).not.toContain('ERR_ERL_UNEXPECTED_X_FORWARDED_FOR');
    } finally {
      console.error = origConsoleError;
    }

    // 2. When only an explicit non-loopback proxy IP is trusted, loopback callers cannot spoof X-Forwarded-For to bypass rate limits
    const prodApp = createApp({
      env: {
        ...baseEnv,
        NODE_ENV: 'production',
        TRUST_PROXY: '10.0.0.10',
        RATE_LIMIT_MAX_REQUESTS: 2,
      },
      logger: createLogger('silent', 'api-trust-proxy-prod-test'),
    });
    const p1 = await request(prodApp).get('/api/v1/health').set('X-Forwarded-For', '198.51.100.1');
    const p2 = await request(prodApp).get('/api/v1/health').set('X-Forwarded-For', '198.51.100.2');
    const p3 = await request(prodApp).get('/api/v1/health').set('X-Forwarded-For', '198.51.100.3');
    expect(p1.status).toBe(200);
    expect(p2.status).toBe(200);
    expect(p3.status).toBe(429);
  });
});
