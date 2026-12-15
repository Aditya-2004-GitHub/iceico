import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabaseService,
  type DatabaseService,
  MembershipStatus,
  TenantStatus,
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
import { hashPassword } from '../modules/auth/auth.crypto.js';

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
    'DATABASE_URL, APP_DATABASE_URL, AUTH_DATABASE_URL, and PLATFORM_ADMIN_DATABASE_URL are required for Platform Admin integration tests',
  );
}

class NoopMailAdapter implements MailAdapter {
  async sendVerificationEmail(_msg: EmailVerificationMessage): Promise<void> {}
  async sendPasswordResetEmail(_msg: PasswordResetMessage): Promise<void> {}
}

function extractCookies(setCookieHeaders: string | string[] | undefined): Record<string, string> {
  const headers = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : setCookieHeaders
      ? [setCookieHeaders]
      : [];
  const result: Record<string, string> = {};
  for (const header of headers) {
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

describe('Platform Admin & Tenant Management Integration', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let authAuditDb: DatabaseService;
  let platformAdminDb: DatabaseService;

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
  const logger = createLogger('silent', 'platform-admin-test');

  let platformAdminEmail: string;
  let ownerEmail: string;
  let agentEmail: string;
  let ordinaryEmail: string;
  const password = 'StrongPassword123!';

  let platformAdminUserId: string;
  let ownerUserId: string;
  let agentUserId: string;
  let ordinaryUserId: string;
  let tenantAId: string;
  let tenantBId: string;
  let deletedTenantId: string;
  let ownerMembershipAId: string;
  let agentMembershipAId: string;
  let adminMembershipAId: string;

  beforeAll(async () => {
    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl });
    authAuditDb = createDatabaseService({ databaseUrl: authUrl, maxPoolSize: 2 });
    platformAdminDb = createDatabaseService({ databaseUrl: platformAdminUrl, maxPoolSize: 2 });

    await Promise.all([
      adminDb.connect(),
      appDb.connect(),
      authAuditDb.connect(),
      platformAdminDb.connect(),
    ]);

    const passwordHash = await hashPassword(password);
    platformAdminEmail = `padmin-${suffix}@example.com`;
    ownerEmail = `powner-${suffix}@example.com`;
    agentEmail = `pagent-${suffix}@example.com`;
    ordinaryEmail = `puser-${suffix}@example.com`;

    const [pAdmin, owner, agent, ordinary] = await Promise.all([
      adminDb.client.user.create({
        data: {
          email: platformAdminEmail,
          passwordHash,
          name: 'Platform Admin Tester',
          status: UserStatus.ACTIVE,
          isPlatformAdmin: true,
          emailVerifiedAt: new Date(),
        },
      }),
      adminDb.client.user.create({
        data: {
          email: ownerEmail,
          passwordHash,
          name: 'Tenant Owner Tester',
          status: UserStatus.ACTIVE,
          isPlatformAdmin: false,
          emailVerifiedAt: new Date(),
        },
      }),
      adminDb.client.user.create({
        data: {
          email: agentEmail,
          passwordHash,
          name: 'Tenant Agent Tester',
          status: UserStatus.ACTIVE,
          isPlatformAdmin: false,
          emailVerifiedAt: new Date(),
        },
      }),
      adminDb.client.user.create({
        data: {
          email: ordinaryEmail,
          passwordHash,
          name: 'Ordinary User Tester',
          status: UserStatus.ACTIVE,
          isPlatformAdmin: false,
          emailVerifiedAt: new Date(),
        },
      }),
    ]);

    platformAdminUserId = pAdmin.id;
    ownerUserId = owner.id;
    agentUserId = agent.id;
    ordinaryUserId = ordinary.id;
    createdUserIds.push(platformAdminUserId, ownerUserId, agentUserId, ordinaryUserId);

    const [ownerRole, agentRole] = await Promise.all([
      adminDb.client.role.findFirstOrThrow({
        where: { name: 'Tenant Owner', tenantId: null },
      }),
      adminDb.client.role.findFirstOrThrow({
        where: { name: 'Agent', tenantId: null },
      }),
    ]);

    const [tenantA, tenantB, tenantDeleted] = await Promise.all([
      adminDb.client.tenant.create({
        data: {
          name: `Acme Alpha ${suffix}`,
          slug: `acme-alpha-${suffix}`,
          status: TenantStatus.ACTIVE,
        },
      }),
      adminDb.client.tenant.create({
        data: {
          name: `Beta Suspended ${suffix}`,
          slug: `beta-suspended-${suffix}`,
          status: TenantStatus.SUSPENDED,
        },
      }),
      adminDb.client.tenant.create({
        data: {
          name: `Deleted Org ${suffix}`,
          slug: `deleted-org-${suffix}`,
          status: TenantStatus.DELETED,
          deletedAt: new Date(),
        },
      }),
    ]);

    tenantAId = tenantA.id;
    tenantBId = tenantB.id;
    deletedTenantId = tenantDeleted.id;
    createdTenantIds.push(tenantAId, tenantBId, deletedTenantId);

    const [mOwner, mAgent, mAdmin] = await Promise.all([
      adminDb.client.tenantMembership.create({
        data: {
          tenantId: tenantAId,
          userId: ownerUserId,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
      adminDb.client.tenantMembership.create({
        data: {
          tenantId: tenantAId,
          userId: agentUserId,
          roleId: agentRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
      adminDb.client.tenantMembership.create({
        data: {
          tenantId: tenantAId,
          userId: platformAdminUserId,
          roleId: agentRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
    ]);

    ownerMembershipAId = mOwner.id;
    agentMembershipAId = mAgent.id;
    adminMembershipAId = mAdmin.id;
  });

  afterAll(async () => {
    if (createdTenantIds.length > 0) {
      await adminDb.client.auditLog.deleteMany({
        where: { tenantId: { in: createdTenantIds } },
      });
      await adminDb.client.tenant.deleteMany({
        where: { id: { in: createdTenantIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await adminDb.client.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    await Promise.all([
      platformAdminDb.disconnect(),
      authAuditDb.disconnect(),
      appDb.disconnect(),
      adminDb.disconnect(),
    ]);
  });

  async function loginAs(email: string) {
    const app = createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      mailAdapter: new NoopMailAdapter(),
    });
    const loginRes = await request(app).post('/api/v1/auth/login').send({ email, password });
    expect(loginRes.status).toBe(200);
    const cookies = extractCookies(loginRes.headers['set-cookie']);
    return { app, cookies };
  }

  it('enforces platform_admin_user role verification and rejects non-admin roles', async () => {
    await expect(platformAdminDb.verifyRole('platform_admin_user')).resolves.toBe(
      'platform_admin_user',
    );
    await expect(appDb.verifyRole('platform_admin_user')).rejects.toThrow(
      'Unexpected PostgreSQL role',
    );
    await expect(authAuditDb.verifyRole('platform_admin_user')).rejects.toThrow(
      'Unexpected PostgreSQL role',
    );
  });

  it('denies unauthenticated, ordinary user, Tenant Owner, and Agent access', async () => {
    const app = createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      mailAdapter: new NoopMailAdapter(),
    });

    const unauth = await request(app).get('/api/v1/platform-admin/overview');
    expect(unauth.status).toBe(401);

    for (const email of [ordinaryEmail, ownerEmail, agentEmail]) {
      const session = await loginAs(email);
      const res = await request(session.app)
        .get('/api/v1/platform-admin/tenants')
        .set('Cookie', toCookieHeader(session.cookies));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
  });

  it('supports overview metrics, search, filter, sort, pagination, and safe tenant detail', async () => {
    const { app, cookies } = await loginAs(platformAdminEmail);

    const overviewRes = await request(app)
      .get('/api/v1/platform-admin/overview')
      .set('Cookie', toCookieHeader(cookies));
    expect(overviewRes.status).toBe(200);
    expect(overviewRes.body.data.metrics.totalTenants).toBeGreaterThanOrEqual(3);
    expect(overviewRes.body.data.metrics.activeTenants).toBeGreaterThanOrEqual(1);
    expect(overviewRes.body.data.metrics.suspendedTenants).toBeGreaterThanOrEqual(1);
    expect(overviewRes.body.data.metrics.totalUsers).toBeGreaterThanOrEqual(4);

    const searchRes = await request(app)
      .get('/api/v1/platform-admin/tenants')
      .query({ search: `acme-alpha-${suffix}`, status: 'ACTIVE', page: 1, pageSize: 10 })
      .set('Cookie', toCookieHeader(cookies));
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.data.items).toHaveLength(1);
    expect(searchRes.body.data.items[0].id).toBe(tenantAId);

    const uuidSearchRes = await request(app)
      .get('/api/v1/platform-admin/tenants')
      .query({ search: tenantBId })
      .set('Cookie', toCookieHeader(cookies));
    expect(uuidSearchRes.status).toBe(200);
    expect(uuidSearchRes.body.data.items).toHaveLength(1);
    expect(uuidSearchRes.body.data.items[0].id).toBe(tenantBId);

    const detailRes = await request(app)
      .get(`/api/v1/platform-admin/tenants/${tenantAId}`)
      .set('Cookie', toCookieHeader(cookies));
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.tenant.id).toBe(tenantAId);
    expect(detailRes.body.data.tenant.membershipStats.active).toBe(3);
    const serialized = JSON.stringify(detailRes.body);
    expect(serialized).not.toContain('passwordHash');
    expect(serialized).not.toContain('credentialRef');
  });

  it('enforces CSRF, validates transitions, prevents concurrent race & writes transactional audit logs', async () => {
    const { app, cookies } = await loginAs(platformAdminEmail);

    // Missing CSRF rejected
    const missingCsrf = await request(app)
      .patch(`/api/v1/platform-admin/tenants/${tenantAId}/status`)
      .set('Cookie', toCookieHeader(cookies))
      .send({ status: 'SUSPENDED', reason: 'Missing CSRF check' });
    expect(missingCsrf.status).toBe(403);
    expect(missingCsrf.body.error.code).toBe('CSRF_INVALID');

    // Concurrent suspension: one wins (200), one conflicts (409)
    const [r1, r2] = await Promise.all([
      request(app)
        .patch(`/api/v1/platform-admin/tenants/${tenantAId}/status`)
        .set('Cookie', toCookieHeader(cookies))
        .set('X-CSRF-Token', cookies['wa_csrf']!)
        .send({ status: 'SUSPENDED', reason: 'Concurrent test suspension' }),
      request(app)
        .patch(`/api/v1/platform-admin/tenants/${tenantAId}/status`)
        .set('Cookie', toCookieHeader(cookies))
        .set('X-CSRF-Token', cookies['wa_csrf']!)
        .send({ status: 'SUSPENDED', reason: 'Concurrent test suspension' }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const suspendAudits = await adminDb.client.auditLog.findMany({
      where: {
        tenantId: tenantAId,
        action: 'platform_admin.tenant.suspended',
      },
    });
    expect(suspendAudits).toHaveLength(1);
    expect(suspendAudits[0]?.actorUserId).toBe(platformAdminUserId);

    // Deleted tenant cannot transition
    const deletedRes = await request(app)
      .patch(`/api/v1/platform-admin/tenants/${deletedTenantId}/status`)
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .send({ status: 'ACTIVE', reason: 'Attempt to reactivate deleted tenant' });
    expect(deletedRes.status).toBe(409);
    expect(deletedRes.body.error.code).toBe('INVALID_TENANT_TRANSITION');

    // Reactivate Tenant A
    const reactivateRes = await request(app)
      .patch(`/api/v1/platform-admin/tenants/${tenantAId}/status`)
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .send({ status: 'ACTIVE', reason: 'Compliance verification completed' });
    expect(reactivateRes.status).toBe(200);
    expect(reactivateRes.body.data.tenant.status).toBe('ACTIVE');
  });

  it('protects final Tenant Owner, blocks self-privilege modification, and audits membership mutations', async () => {
    const { app, cookies } = await loginAs(platformAdminEmail);

    const listRes = await request(app)
      .get(`/api/v1/platform-admin/tenants/${tenantAId}/memberships`)
      .set('Cookie', toCookieHeader(cookies));
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.items.length).toBe(3);
    expect(JSON.stringify(listRes.body)).not.toContain('passwordHash');

    // Protect final active Tenant Owner from suspension or removal
    const suspendOwnerRes = await request(app)
      .patch(`/api/v1/platform-admin/tenants/${tenantAId}/memberships/${ownerMembershipAId}/status`)
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .send({ status: 'SUSPENDED', reason: 'Attempt to suspend final owner' });
    expect(suspendOwnerRes.status).toBe(409);
    expect(suspendOwnerRes.body.error.code).toBe('LAST_TENANT_OWNER_PROTECTED');

    const removeOwnerRes = await request(app)
      .delete(`/api/v1/platform-admin/tenants/${tenantAId}/memberships/${ownerMembershipAId}`)
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .send({ reason: 'Attempt to remove final owner' });
    expect(removeOwnerRes.status).toBe(409);
    expect(removeOwnerRes.body.error.code).toBe('LAST_TENANT_OWNER_PROTECTED');

    // Block platform admin from modifying their own membership
    const selfModRes = await request(app)
      .patch(`/api/v1/platform-admin/tenants/${tenantAId}/memberships/${adminMembershipAId}/status`)
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .send({ status: 'SUSPENDED', reason: 'Self modification attempt' });
    expect(selfModRes.status).toBe(403);
    expect(selfModRes.body.error.code).toBe('SELF_PRIVILEGE_MODIFICATION_FORBIDDEN');

    // Suspend and reactivate Agent membership
    const suspendAgentRes = await request(app)
      .patch(`/api/v1/platform-admin/tenants/${tenantAId}/memberships/${agentMembershipAId}/status`)
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .send({ status: 'SUSPENDED', reason: 'Temporary agent suspension' });
    expect(suspendAgentRes.status).toBe(200);
    expect(suspendAgentRes.body.data.membership.status).toBe('SUSPENDED');

    const removeAgentRes = await request(app)
      .delete(`/api/v1/platform-admin/tenants/${tenantAId}/memberships/${agentMembershipAId}`)
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .send({ reason: 'Offboarding agent from tenant' });
    expect(removeAgentRes.status).toBe(200);
    expect(removeAgentRes.body.data.removed).toBe(true);
  });

  it('serializes concurrent Tenant Owner suspensions and removals via row locking', async () => {
    const { app, cookies } = await loginAs(platformAdminEmail);
    const ownerRole = await adminDb.client.role.findFirstOrThrow({
      where: { name: 'Tenant Owner', tenantId: null },
    });

    // 1. Concurrent suspension of two active Tenant Owners
    const suspendTenant = await adminDb.client.tenant.create({
      data: {
        name: `Concurrent Suspend ${suffix}`,
        slug: `concurrent-suspend-${suffix}`,
        status: TenantStatus.ACTIVE,
      },
    });
    createdTenantIds.push(suspendTenant.id);

    const [m1, m2] = await Promise.all([
      adminDb.client.tenantMembership.create({
        data: {
          tenantId: suspendTenant.id,
          userId: ownerUserId,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
      adminDb.client.tenantMembership.create({
        data: {
          tenantId: suspendTenant.id,
          userId: ordinaryUserId,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
    ]);

    const [s1, s2] = await Promise.all([
      request(app)
        .patch(`/api/v1/platform-admin/tenants/${suspendTenant.id}/memberships/${m1.id}/status`)
        .set('Cookie', toCookieHeader(cookies))
        .set('X-CSRF-Token', cookies['wa_csrf']!)
        .send({ status: 'SUSPENDED', reason: 'Concurrent suspend owner 1' }),
      request(app)
        .patch(`/api/v1/platform-admin/tenants/${suspendTenant.id}/memberships/${m2.id}/status`)
        .set('Cookie', toCookieHeader(cookies))
        .set('X-CSRF-Token', cookies['wa_csrf']!)
        .send({ status: 'SUSPENDED', reason: 'Concurrent suspend owner 2' }),
    ]);

    expect([s1.status, s2.status].sort((a, b) => a - b)).toEqual([200, 409]);
    const rejectedSuspend = s1.status === 409 ? s1 : s2;
    expect(rejectedSuspend.body.error.code).toBe('LAST_TENANT_OWNER_PROTECTED');

    const remainingActiveOwnersAfterSuspend = await adminDb.client.tenantMembership.count({
      where: {
        tenantId: suspendTenant.id,
        status: MembershipStatus.ACTIVE,
        roleId: ownerRole.id,
      },
    });
    expect(remainingActiveOwnersAfterSuspend).toBe(1);

    const suspendAuditLogs = await adminDb.client.auditLog.findMany({
      where: {
        tenantId: suspendTenant.id,
        action: 'platform_admin.membership.suspended',
      },
    });
    expect(suspendAuditLogs).toHaveLength(1);

    // 2. Concurrent removal of two active Tenant Owners
    const deleteTenant = await adminDb.client.tenant.create({
      data: {
        name: `Concurrent Delete ${suffix}`,
        slug: `concurrent-delete-${suffix}`,
        status: TenantStatus.ACTIVE,
      },
    });
    createdTenantIds.push(deleteTenant.id);

    const [d1, d2] = await Promise.all([
      adminDb.client.tenantMembership.create({
        data: {
          tenantId: deleteTenant.id,
          userId: ownerUserId,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
      adminDb.client.tenantMembership.create({
        data: {
          tenantId: deleteTenant.id,
          userId: ordinaryUserId,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
    ]);

    const [delRes1, delRes2] = await Promise.all([
      request(app)
        .delete(`/api/v1/platform-admin/tenants/${deleteTenant.id}/memberships/${d1.id}`)
        .set('Cookie', toCookieHeader(cookies))
        .set('X-CSRF-Token', cookies['wa_csrf']!)
        .send({ reason: 'Concurrent remove owner 1' }),
      request(app)
        .delete(`/api/v1/platform-admin/tenants/${deleteTenant.id}/memberships/${d2.id}`)
        .set('Cookie', toCookieHeader(cookies))
        .set('X-CSRF-Token', cookies['wa_csrf']!)
        .send({ reason: 'Concurrent remove owner 2' }),
    ]);

    expect([delRes1.status, delRes2.status].sort((a, b) => a - b)).toEqual([200, 409]);
    const rejectedDelete = delRes1.status === 409 ? delRes1 : delRes2;
    expect(rejectedDelete.body.error.code).toBe('LAST_TENANT_OWNER_PROTECTED');

    const remainingActiveOwnersAfterDelete = await adminDb.client.tenantMembership.count({
      where: {
        tenantId: deleteTenant.id,
        status: MembershipStatus.ACTIVE,
        roleId: ownerRole.id,
      },
    });
    expect(remainingActiveOwnersAfterDelete).toBe(1);

    const deleteAuditLogs = await adminDb.client.auditLog.findMany({
      where: {
        tenantId: deleteTenant.id,
        action: 'platform_admin.membership.removed',
      },
    });
    expect(deleteAuditLogs).toHaveLength(1);
  });

  it('verifies cookie attributes, CSRF validation, CORS origin enforcement, and login/logout lifecycle', async () => {
    const app = createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      mailAdapter: new NoopMailAdapter(),
    });

    // Reject unauthorized cross-origin request
    const badOrigin = await request(app)
      .get('/api/v1/health')
      .set('Origin', 'https://evil.example.com');
    expect(badOrigin.status).toBe(500);
    expect(badOrigin.headers['access-control-allow-origin']).toBeUndefined();

    // Login sets HttpOnly access/refresh cookies and JS-readable wa_csrf cookie
    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', 'http://localhost:4200')
      .send({ email: platformAdminEmail, password });
    expect(loginRes.status).toBe(200);
    expect(loginRes.headers['access-control-allow-origin']).toBe('http://localhost:4200');

    const setCookies = loginRes.headers['set-cookie'] as unknown as string[];
    const accessCookie = setCookies.find((c) => c.startsWith('wa_access='));
    const refreshCookie = setCookies.find((c) => c.startsWith('wa_refresh='));
    const csrfCookie = setCookies.find((c) => c.startsWith('wa_csrf='));

    expect(accessCookie).toContain('HttpOnly');
    expect(refreshCookie).toContain('HttpOnly');
    expect(csrfCookie).toBeTruthy();
    expect(csrfCookie).not.toContain('HttpOnly');

    const cookies = extractCookies(setCookies);

    // Invalid CSRF token rejected
    const invalidCsrf = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', 'wrong-csrf-token-value');
    expect(invalidCsrf.status).toBe(403);
    expect(invalidCsrf.body.error.code).toBe('CSRF_INVALID');

    // Valid CSRF token succeeds on logout
    const validLogout = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!);
    expect(validLogout.status).toBe(200);
  });

  it('creates an isolated business workspace with initial owner, subscription, and audit log, and rejects duplicate slugs', async () => {
    const app = createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      mailAdapter: new NoopMailAdapter(),
    });

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', 'http://localhost:4200')
      .send({ email: platformAdminEmail, password });
    expect(loginRes.status).toBe(200);
    const cookies = extractCookies(loginRes.headers['set-cookie'] as unknown as string[]);

    const uniqueSlug = `ucn-india-${suffix}`;
    const ownerEmail = `ucn-owner-${suffix}@example.com`;
    const createRes = await request(app)
      .post('/api/v1/platform-admin/tenants')
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .send({
        businessName: 'UCN India',
        slug: uniqueSlug,
        planCode: 'starter',
        timezone: 'Asia/Kolkata',
        ownerName: 'UCN Owner',
        ownerEmail,
        reason: 'Onboarding new isolated client workspace',
      });

    expect(createRes.status).toBe(201);
    const created = createRes.body.data;
    createdTenantIds.push(created.tenant.id);
    createdUserIds.push(created.owner.userId);

    expect(created.tenant.name).toBe('UCN India');
    expect(created.tenant.slug).toBe(uniqueSlug);
    expect(created.tenant.status).toBe('ACTIVE');
    expect(created.tenant.plan.code).toBe('starter');
    expect(created.owner.email).toBe(ownerEmail);
    expect(created.passwordSetupRequired).toBe(true);
    expect(created.passwordSetupToken).toBeUndefined();

    const [sub, membership, auditLogs] = await Promise.all([
      adminDb.client.subscription.findFirst({ where: { tenantId: created.tenant.id } }),
      adminDb.client.tenantMembership.findFirst({
        where: { tenantId: created.tenant.id, userId: created.owner.userId },
      }),
      adminDb.client.auditLog.findMany({
        where: {
          tenantId: created.tenant.id,
          action: 'platform_admin.tenant.created',
        },
      }),
    ]);

    expect(sub).toBeTruthy();
    expect(membership?.status).toBe(MembershipStatus.ACTIVE);
    expect(auditLogs).toHaveLength(1);

    const duplicateRes = await request(app)
      .post('/api/v1/platform-admin/tenants')
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .send({
        businessName: 'UCN India Duplicate',
        slug: uniqueSlug,
        planCode: 'starter',
        timezone: 'Asia/Kolkata',
        ownerName: 'UCN Owner Two',
        ownerEmail: `ucn-owner-2-${suffix}@example.com`,
        reason: 'Testing duplicate slug rejection',
      });

    expect(duplicateRes.status).toBe(409);

    const deleteRes = await request(app)
      .delete(`/api/v1/platform-admin/tenants/${created.tenant.id}`)
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .send({ reason: 'Deleting temporary workspace after verification' });

    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.data).toEqual({
      deleted: true,
      tenantId: created.tenant.id,
      businessName: 'UCN India',
      slug: uniqueSlug,
    });

    const [deletedTenantRow, deleteAuditLogs] = await Promise.all([
      adminDb.client.tenant.findUnique({ where: { id: created.tenant.id } }),
      adminDb.client.auditLog.findMany({
        where: {
          resourceType: 'tenant',
          resourceId: created.tenant.id,
          action: 'platform_admin.tenant.deleted',
        },
      }),
    ]);

    expect(deletedTenantRow).toBeNull();
    expect(deleteAuditLogs).toHaveLength(1);
    await adminDb.client.auditLog.deleteMany({
      where: { resourceType: 'tenant', resourceId: created.tenant.id },
    });
  });
});
