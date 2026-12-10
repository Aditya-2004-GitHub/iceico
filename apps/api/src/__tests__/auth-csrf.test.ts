import { describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { AuthController } from '../modules/auth/auth.controller.js';
import { CSRF_COOKIE_NAME, requireCsrf } from '../common/middleware/csrf.middleware.js';
import type { AuthService } from '../modules/auth/auth.service.js';
import { parseApiEnv } from '../config/env.js';

function createTestEnv() {
  return parseApiEnv({
    NODE_ENV: 'test',
    APP_DATABASE_URL: 'postgresql://app_user:test@localhost:5433/test',
    AUTH_DATABASE_URL: 'postgresql://auth_system_user:test@localhost:5433/test',
    PLATFORM_ADMIN_DATABASE_URL: 'postgresql://platform_admin_user:test@localhost:5433/test',
    INGEST_DATABASE_URL: 'postgresql://ingest_user:test@localhost:5433/test',
  });
}

describe('Auth CSRF Endpoint & Middleware', () => {
  it('issues a new CSRF cookie when missing and rotates when ?rotate=1', async () => {
    const controller = new AuthController({} as AuthService, createTestEnv());
    const cookiesSet: Array<{ name: string; value: string; options: Record<string, unknown> }> = [];
    const jsonPayloads: unknown[] = [];

    const makeRes = () =>
      ({
        locals: { requestId: 'req-1' },
        cookie: vi.fn((name: string, value: string, options: Record<string, unknown>) => {
          cookiesSet.push({ name, value, options });
        }),
        status: vi.fn().mockReturnThis(),
        json: vi.fn((payload: unknown) => {
          jsonPayloads.push(payload);
        }),
      }) as unknown as Response;

    await controller.csrf({ query: {}, cookies: {} } as unknown as Request, makeRes());
    expect(cookiesSet[0]?.name).toBe(CSRF_COOKIE_NAME);
    expect(cookiesSet[0]?.value.length).toBeGreaterThanOrEqual(32);
    expect(cookiesSet[0]?.options['httpOnly']).toBe(false);

    const firstToken = cookiesSet[0]!.value;

    // Reuses existing valid cookie if rotate is not set
    await controller.csrf(
      { query: {}, cookies: { [CSRF_COOKIE_NAME]: firstToken } } as unknown as Request,
      makeRes(),
    );
    expect(cookiesSet[1]?.value).toBe(firstToken);

    // Rotates when rotate=1
    await controller.csrf(
      { query: { rotate: '1' }, cookies: { [CSRF_COOKIE_NAME]: firstToken } } as unknown as Request,
      makeRes(),
    );
    expect(cookiesSet[2]?.value).not.toBe(firstToken);
  });

  it('rejects missing or mismatched CSRF tokens and allows matching tokens', () => {
    const nextBad = vi.fn();
    requireCsrf(
      {
        method: 'POST',
        cookies: { [CSRF_COOKIE_NAME]: 'valid_csrf_token_123456' },
        header: () => 'wrong_token',
      } as unknown as Request,
      {} as Response,
      nextBad,
    );
    expect(nextBad).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 403, code: 'CSRF_INVALID' }),
    );

    const nextOk = vi.fn();
    requireCsrf(
      {
        method: 'POST',
        cookies: { [CSRF_COOKIE_NAME]: 'valid_csrf_token_123456' },
        header: () => 'valid_csrf_token_123456',
      } as unknown as Request,
      {} as Response,
      nextOk,
    );
    expect(nextOk).toHaveBeenCalledWith();
  });
});
