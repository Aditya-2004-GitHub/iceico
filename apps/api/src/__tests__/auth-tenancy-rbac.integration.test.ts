import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AuthTokenType,
  ConsentStatus,
  createDatabaseService,
  type DatabaseService,
  MembershipStatus,
  UserStatus,
} from '@whatsapp-saas/database';
import { createApp } from '../app.js';
import { createLogger } from '../common/logger/logger.js';
import { parseApiEnv } from '../config/env.js';
import type {
  EmailVerificationMessage,
  MailAdapter,
  PasswordResetMessage,
} from '../infrastructure/mail/mail.adapter.js';
import { hashToken } from '../modules/auth/auth.crypto.js';
import { createRequireAuthMiddleware } from '../common/middleware/auth.middleware.js';
import { createRequireTenantMiddleware } from '../common/middleware/tenant.middleware.js';
import { requirePermission, requirePlatformAdmin } from '../common/middleware/rbac.middleware.js';
import { TenantsRepository } from '../modules/tenants/tenants.repository.js';
import { TenantsService } from '../modules/tenants/tenants.service.js';

if (
  !process.env['DATABASE_URL'] ||
  !process.env['APP_DATABASE_URL'] ||
  !process.env['AUTH_DATABASE_URL'] ||
  !process.env['PLATFORM_ADMIN_DATABASE_URL']
) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];
const authUrl = process.env['AUTH_DATABASE_URL'];
const platformAdminUrl = process.env['PLATFORM_ADMIN_DATABASE_URL'];

if (!adminUrl || !appUrl || !authUrl || !platformAdminUrl) {
  throw new Error(
    'DATABASE_URL, APP_DATABASE_URL, AUTH_DATABASE_URL, and PLATFORM_ADMIN_DATABASE_URL are required for API integration tests',
  );
}

class InMemoryTestMailAdapter implements MailAdapter {
  public verificationTokens = new Map<string, string>();
  public resetTokens = new Map<string, string>();

  async sendVerificationEmail(msg: EmailVerificationMessage): Promise<void> {
    this.verificationTokens.set(msg.to, msg.token);
  }

  async sendPasswordResetEmail(msg: PasswordResetMessage): Promise<void> {
    this.resetTokens.set(msg.to, msg.token);
  }
}

class FailingMailAdapter implements MailAdapter {
  async sendVerificationEmail(): Promise<void> {
    throw new Error('Simulated SMTP outage');
  }

  async sendPasswordResetEmail(): Promise<void> {
    throw new Error('Simulated SMTP outage');
  }
}

function extractCookies(setCookieHeaders: string[] | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const header of setCookieHeaders ?? []) {
    const [pair] = header.split(';');
    if (!pair) continue;
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    result[pair.slice(0, eqIdx).trim()] = pair.slice(eqIdx + 1).trim();
  }
  return result;
}

function toCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

describe('Auth, Sessions, Multi-Tenancy & RBAC Integration', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let authAuditDb: DatabaseService;
  let platformAdminDb: DatabaseService;
  const mail = new InMemoryTestMailAdapter();
  const suffix = randomUUID().slice(0, 8);
  const createdUserIds: string[] = [];
  const createdTenantIds: string[] = [];
  const env = parseApiEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    APP_DATABASE_URL: appUrl,
    AUTH_DATABASE_URL: authUrl,
    PLATFORM_ADMIN_DATABASE_URL: platformAdminUrl,
    INGEST_DATABASE_URL:
      process.env['INGEST_DATABASE_URL'] ??
      'postgresql://webhook_ingest_user:test@localhost:5433/test',
    ACCESS_TOKEN_SECRET: 'test_only_access_token_secret_at_least_32_chars',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
    RATE_LIMIT_MAX_REQUESTS: '1000',
  });
  const logger = createLogger('silent', 'auth-test');

  beforeAll(async () => {
    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl });
    authAuditDb = createDatabaseService({ databaseUrl: authUrl, maxPoolSize: 2 });
    platformAdminDb = createDatabaseService({ databaseUrl: platformAdminUrl, maxPoolSize: 1 });
    await Promise.all([
      adminDb.connect(),
      appDb.connect(),
      authAuditDb.connect(),
      platformAdminDb.connect(),
    ]);
  });

  afterAll(async () => {
    if (createdTenantIds.length > 0) {
      await adminDb.client.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
    }
    if (createdUserIds.length > 0) {
      await adminDb.client.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await Promise.all([
      platformAdminDb.disconnect(),
      authAuditDb.disconnect(),
      appDb.disconnect(),
      adminDb.disconnect(),
    ]);
  });

  it('handles concurrent registration race, atomic email verification, login, refresh rotation & reuse detection', async () => {
    const app = createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      mailAdapter: mail,
    });
    const email = `User.${suffix}@Example.com`;
    const normalizedEmail = email.toLowerCase();

    // 1. Concurrent registration for the same normalized email: 1 succeeds (201), 1 gets 409 EMAIL_EXISTS
    const [reg1, reg2] = await Promise.all([
      request(app).post('/api/v1/auth/register').send({
        email,
        password: 'StrongPassword123!',
        name: 'Alice Tester',
      }),
      request(app).post('/api/v1/auth/register').send({
        email: normalizedEmail,
        password: 'StrongPassword123!',
        name: 'Alice Race',
      }),
    ]);
    const regStatuses = [reg1.status, reg2.status].sort();
    expect(regStatuses).toEqual([201, 409]);
    const winnerReg = reg1.status === 201 ? reg1 : reg2;
    const userId = winnerReg.body.data.user.id as string;
    expect(winnerReg.body.data.user.email).toBe(normalizedEmail);
    expect(winnerReg.body.data.user.passwordHash).toBeUndefined();
    createdUserIds.push(userId);

    // 2. Login blocked before email verification
    const unverifiedLogin = await request(app).post('/api/v1/auth/login').send({
      email: normalizedEmail,
      password: 'StrongPassword123!',
    });
    expect(unverifiedLogin.status).toBe(403);
    expect(unverifiedLogin.body.error.code).toBe('EMAIL_NOT_VERIFIED');

    // 3. Concurrent email verification: only 1 succeeds, 1 fails
    const verifyToken = mail.verificationTokens.get(normalizedEmail)!;
    expect(verifyToken).toBeTruthy();
    const [ver1, ver2] = await Promise.all([
      request(app).post('/api/v1/auth/verify-email').send({ token: verifyToken }),
      request(app).post('/api/v1/auth/verify-email').send({ token: verifyToken }),
    ]);
    expect([ver1.status, ver2.status].sort()).toEqual([200, 400]);

    // Reusing verification token again fails
    const verReuse = await request(app)
      .post('/api/v1/auth/verify-email')
      .send({ token: verifyToken });
    expect(verReuse.status).toBe(400);

    // 4. Bad password rejected
    const badPwRes = await request(app).post('/api/v1/auth/login').send({
      email: normalizedEmail,
      password: 'WrongPassword!',
    });
    expect(badPwRes.status).toBe(401);

    // 5. Successful login sets HttpOnly cookies + CSRF cookie
    const loginRes = await request(app).post('/api/v1/auth/login').send({
      email: normalizedEmail,
      password: 'StrongPassword123!',
    });
    expect(loginRes.status).toBe(200);
    const setCookies = loginRes.headers['set-cookie'] as unknown as string[];
    expect(setCookies.some((c) => c.startsWith('wa_access=') && c.includes('HttpOnly'))).toBe(true);
    expect(setCookies.some((c) => c.startsWith('wa_refresh=') && c.includes('HttpOnly'))).toBe(
      true,
    );
    const cookies1 = extractCookies(setCookies);
    expect(cookies1['wa_csrf']).toBeTruthy();

    // 6. CSRF validation rejects missing x-csrf-token
    const csrfFail = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', toCookieHeader(cookies1));
    expect(csrfFail.status).toBe(403);
    expect(csrfFail.body.error.code).toBe('CSRF_INVALID');

    // 7. Concurrent refresh race with the same original token: at most 1 succeeds, no orphan active sessions
    const [ref1, ref2] = await Promise.all([
      request(app)
        .post('/api/v1/auth/refresh')
        .set('Cookie', toCookieHeader(cookies1))
        .set('x-csrf-token', cookies1['wa_csrf']!),
      request(app)
        .post('/api/v1/auth/refresh')
        .set('Cookie', toCookieHeader(cookies1))
        .set('x-csrf-token', cookies1['wa_csrf']!),
    ]);
    const refStatuses = [ref1.status, ref2.status].sort();
    expect(refStatuses).toEqual([200, 401]);

    // Because concurrent refresh race triggers family revocation, 0 active sessions remain for this user
    const activeAfterRace = await appDb.client.session.count({
      where: { userId, revokedAt: null },
    });
    expect(activeAfterRace).toBe(0);

    // 8. Sequential rotation + replay detection
    const login2 = await request(app).post('/api/v1/auth/login').send({
      email: normalizedEmail,
      password: 'StrongPassword123!',
    });
    const seqCookies1 = extractCookies(login2.headers['set-cookie'] as unknown as string[]);
    const seqRefresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', toCookieHeader(seqCookies1))
      .set('x-csrf-token', seqCookies1['wa_csrf']!);
    expect(seqRefresh.status).toBe(200);
    const seqCookies2 = extractCookies(seqRefresh.headers['set-cookie'] as unknown as string[]);

    const replayRes = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', toCookieHeader(seqCookies1))
      .set('x-csrf-token', seqCookies1['wa_csrf']!);
    expect(replayRes.status).toBe(401);
    expect(replayRes.body.error.code).toBe('TOKEN_REUSE_DETECTED');

    const meAfterReplay = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', toCookieHeader(seqCookies2));
    expect(meAfterReplay.status).toBe(401);

    // Verify audit events were recorded via auth_system_user and readable by platform_admin_user
    const audits = await platformAdminDb.client.auditLog.findMany({
      where: { actorUserId: userId },
      select: { action: true },
    });
    const actions = new Set(audits.map((a) => a.action));
    expect(actions.has('auth.register')).toBe(true);
    expect(actions.has('auth.email_verified')).toBe(true);
    expect(actions.has('auth.login_failed')).toBe(true);
    expect(actions.has('auth.login')).toBe(true);
    expect(actions.has('auth.refresh_reuse_detected')).toBe(true);
  });

  it('enforces atomic password reset, expired/concurrent reset rejection, mail-failure resilience, and session revocation', async () => {
    const app = createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      mailAdapter: mail,
    });
    const email = `reset.${suffix}@example.com`;

    const regRes = await request(app).post('/api/v1/auth/register').send({
      email,
      password: 'PasswordOne123!',
      name: 'Reset User',
    });
    const userId = regRes.body.data.user.id as string;
    createdUserIds.push(userId);

    await request(app)
      .post('/api/v1/auth/verify-email')
      .send({ token: mail.verificationTokens.get(email) });

    // Expired reset token rejected & password unchanged
    const expiredRaw = 'expired_token_' + randomUUID();
    await appDb.client.authToken.create({
      data: {
        userId,
        type: AuthTokenType.PASSWORD_RESET,
        tokenHash: hashToken(expiredRaw),
        expiresAt: new Date(Date.now() - 60_000),
      },
    });
    const expiredRes = await request(app).post('/api/v1/auth/reset-password').send({
      token: expiredRaw,
      password: 'ShouldNotApply123!',
    });
    expect(expiredRes.status).toBe(400);

    // Forgot password + concurrent reset attempts: exactly 1 succeeds, 1 fails
    await request(app).post('/api/v1/auth/forgot-password').send({ email });
    const resetToken = mail.resetTokens.get(email)!;
    const [rst1, rst2] = await Promise.all([
      request(app).post('/api/v1/auth/reset-password').send({
        token: resetToken,
        password: 'NewPassword123!',
      }),
      request(app).post('/api/v1/auth/reset-password').send({
        token: resetToken,
        password: 'OtherPassword123!',
      }),
    ]);
    expect([rst1.status, rst2.status].sort()).toEqual([200, 400]);

    const winningPassword = rst1.status === 200 ? 'NewPassword123!' : 'OtherPassword123!';

    // Login with winning password & logout
    const loginRes = await request(app).post('/api/v1/auth/login').send({
      email,
      password: winningPassword,
    });
    expect(loginRes.status).toBe(200);
    const cookies = extractCookies(loginRes.headers['set-cookie'] as unknown as string[]);

    const logoutRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', toCookieHeader(cookies))
      .set('x-csrf-token', cookies['wa_csrf']!);
    expect(logoutRes.status).toBe(200);

    const meAfterLogout = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', toCookieHeader(cookies));
    expect(meAfterLogout.status).toBe(401);

    // Mail delivery failure resilience: does not crash or leak internals
    const failingMailApp = createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      mailAdapter: new FailingMailAdapter(),
    });
    const failMailReg = await request(failingMailApp)
      .post('/api/v1/auth/register')
      .send({
        email: `mailfail.${suffix}@example.com`,
        password: 'PasswordOne123!',
        name: 'Mail Fail User',
      });
    expect(failMailReg.status).toBe(201);
    createdUserIds.push(failMailReg.body.data.user.id as string);

    // Suspended account login rejected
    await appDb.client.user.update({
      where: { id: userId },
      data: { status: UserStatus.SUSPENDED },
    });
    const suspendedLogin = await request(app).post('/api/v1/auth/login').send({
      email,
      password: winningPassword,
    });
    expect(suspendedLogin.status).toBe(403);
    expect(suspendedLogin.body.error.code).toBe('ACCOUNT_DISABLED');
  });

  it('enforces multi-tenant memberships, tenant switching, stale JWT rejection, RBAC & RLS tenantDb', async () => {
    const app = createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      mailAdapter: mail,
    });

    const tenant1 = await adminDb.client.tenant.create({
      data: { name: 'Auth Tenant 1', slug: `auth-t1-${suffix}` },
    });
    const tenant2 = await adminDb.client.tenant.create({
      data: { name: 'Auth Tenant 2', slug: `auth-t2-${suffix}` },
    });
    const tenant3 = await adminDb.client.tenant.create({
      data: { name: 'Unauthorized Tenant 3', slug: `auth-t3-${suffix}` },
    });
    createdTenantIds.push(tenant1.id, tenant2.id, tenant3.id);

    // Seed 1 contact per tenant via adminDb
    await adminDb.client.contact.createMany({
      data: [
        {
          tenantId: tenant1.id,
          phoneE164: '+919700000001',
          name: 'T1 Contact',
          consentStatus: ConsentStatus.OPTED_IN,
        },
        {
          tenantId: tenant2.id,
          phoneE164: '+919700000002',
          name: 'T2 Contact',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      ],
    });

    const agentRole = await adminDb.client.role.findFirstOrThrow({
      where: { tenantId: null, name: 'Agent' },
    });
    const ownerRole = await adminDb.client.role.findFirstOrThrow({
      where: { tenantId: null, name: 'Tenant Owner' },
    });
    const platformPerm = await adminDb.client.permission.findUniqueOrThrow({
      where: { key: 'platform:admin' },
    });
    const platformRole = await adminDb.client.role.create({
      data: { tenantId: null, name: `PlatformRole-${suffix}`, isSystem: true },
    });
    await adminDb.client.rolePermission.create({
      data: { roleId: platformRole.id, permissionId: platformPerm.id },
    });

    const email = `multi.${suffix}@example.com`;
    const regRes = await request(app).post('/api/v1/auth/register').send({
      email,
      password: 'MultiPassword123!',
      name: 'Multi Tenant User',
    });
    const userId = regRes.body.data.user.id as string;
    createdUserIds.push(userId);

    await request(app)
      .post('/api/v1/auth/verify-email')
      .send({ token: mail.verificationTokens.get(email) });

    await adminDb.client.tenantMembership.createMany({
      data: [
        { tenantId: tenant1.id, userId, roleId: agentRole.id, status: MembershipStatus.ACTIVE },
        { tenantId: tenant2.id, userId, roleId: ownerRole.id, status: MembershipStatus.ACTIVE },
      ],
    });

    const loginRes = await request(app).post('/api/v1/auth/login').send({
      email,
      password: 'MultiPassword123!',
    });
    const initialCookies = extractCookies(loginRes.headers['set-cookie'] as unknown as string[]);

    // Attempting to switch to unauthorized tenant3 -> 403
    const unauthSwitch = await request(app)
      .post('/api/v1/tenants/switch')
      .set('Cookie', toCookieHeader(initialCookies))
      .set('x-csrf-token', initialCookies['wa_csrf']!)
      .send({ tenantId: tenant3.id });
    expect(unauthSwitch.status).toBe(403);

    // Mount RBAC + RLS-enforced tenantDb test router
    const rbacApp = express();
    rbacApp.use(cookieParser());
    const requireAuth = createRequireAuthMiddleware(appDb.client, env);
    const requireTenant = createRequireTenantMiddleware(appDb);
    rbacApp.get(
      '/test/contacts',
      requireAuth,
      requireTenant,
      requirePermission('contacts:read'),
      async (req, res) => {
        // Query WITHOUT tenantId WHERE clause: RLS app_user + withTenantContext isolates to active tenant
        const contacts = await req.tenantDb!.run((tx) => tx.contact.findMany());
        res.json({ tenantId: req.tenant!.tenantId, contacts });
      },
    );
    rbacApp.get(
      '/test/manage',
      requireAuth,
      requireTenant,
      requirePermission('tenants:manage'),
      (_req, res) => res.json({ ok: true }),
    );
    rbacApp.get('/test/platform', requireAuth, requirePlatformAdmin, (_req, res) =>
      res.json({ ok: true }),
    );

    // Missing tenant context -> 403
    const missingTenantRes = await request(rbacApp)
      .get('/test/contacts')
      .set('Cookie', toCookieHeader(initialCookies));
    expect(missingTenantRes.status).toBe(403);

    // Switch to tenant1
    const switch1 = await request(app)
      .post('/api/v1/tenants/switch')
      .set('Cookie', toCookieHeader(initialCookies))
      .set('x-csrf-token', initialCookies['wa_csrf']!)
      .send({ tenantId: tenant1.id });
    expect(switch1.status).toBe(200);

    // Stale pre-switch JWT (with tid=null) must be rejected when session activeTenantId is now tenant1!
    const staleJwtRes = await request(rbacApp)
      .get('/test/contacts')
      .set('Cookie', toCookieHeader(initialCookies));
    expect(staleJwtRes.status).toBe(401);
    expect(staleJwtRes.body.error?.code ?? staleJwtRes.status).toBeTruthy();

    const cookies1 = {
      ...initialCookies,
      ...extractCookies(switch1.headers['set-cookie'] as unknown as string[]),
    };

    const allowedPerm = await request(rbacApp)
      .get('/test/contacts')
      .set('Cookie', toCookieHeader(cookies1));
    expect(allowedPerm.status).toBe(200);
    expect(allowedPerm.body.tenantId).toBe(tenant1.id);
    expect(allowedPerm.body.contacts).toHaveLength(1);
    expect(allowedPerm.body.contacts[0].name).toBe('T1 Contact');

    expect(
      (await request(rbacApp).get('/test/manage').set('Cookie', toCookieHeader(cookies1))).status,
    ).toBe(403);
    expect(
      (await request(rbacApp).get('/test/platform').set('Cookie', toCookieHeader(cookies1))).status,
    ).toBe(403);

    // Role escalation & platform permission protection
    const tenantsService = new TenantsService(new TenantsRepository(appDb.client, appDb), env);
    await expect(
      tenantsService.assertSafeRoleAssignment({
        actorTenantId: tenant1.id,
        actorPermissions: new Set(['contacts:read']),
        actorIsPlatformAdmin: false,
        targetRoleId: ownerRole.id,
      }),
    ).rejects.toThrow('Cannot assign role with unheld permission');

    await expect(
      tenantsService.assertSafeRoleAssignment({
        actorTenantId: tenant1.id,
        actorPermissions: new Set(['tenants:manage', 'contacts:read']),
        actorIsPlatformAdmin: false,
        targetRoleId: platformRole.id,
      }),
    ).rejects.toThrow('Tenant users cannot assign platform-level permissions');

    await adminDb.client.role.delete({ where: { id: platformRole.id } });
  });

  it('sets secure cookie flag when NODE_ENV=production', () => {
    const prodEnv = parseApiEnv({
      NODE_ENV: 'production',
      APP_DATABASE_URL: appUrl,
      AUTH_DATABASE_URL: authUrl,
      PLATFORM_ADMIN_DATABASE_URL: platformAdminUrl,
      INGEST_DATABASE_URL:
        process.env['INGEST_DATABASE_URL'] ??
        'postgresql://webhook_ingest_user:test@localhost:5433/test',
      ACCESS_TOKEN_SECRET: 'prod_secret_that_is_at_least_32_characters_long',
    });
    expect(prodEnv.cookieSecure).toBe(true);
  });
});
