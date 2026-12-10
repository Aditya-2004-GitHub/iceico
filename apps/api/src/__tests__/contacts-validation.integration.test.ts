import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabaseService,
  type DatabaseService,
  MembershipStatus,
  UserStatus,
} from '@whatsapp-saas/database';
import { createApp } from '../app.js';
import { parseApiEnv } from '../config/env.js';
import { createLogger } from '../common/logger/logger.js';
import { hashPassword } from '../modules/auth/auth.crypto.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL']!;
const appUrl = process.env['APP_DATABASE_URL']!;
const authAuditUrl = process.env['AUTH_DATABASE_URL'] ?? adminUrl;
const platformAdminUrl = process.env['PLATFORM_ADMIN_DATABASE_URL'] ?? adminUrl;
const ingestUrl = process.env['INGEST_DATABASE_URL'] ?? adminUrl;

function extractCookies(setCookieHeader: string | string[] | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  const lines = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const line of lines) {
    const first = line.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      cookies[first.slice(0, eq)] = first.slice(eq + 1);
    }
  }
  return cookies;
}

function toCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

describe('Add Contact Validation, Normalization, Duplicates & Tenant Isolation', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let authAuditDb: DatabaseService;
  let platformAdminDb: DatabaseService;
  let ingestDb: DatabaseService;
  let app: ReturnType<typeof createApp>;

  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];
  let ownerAEmail = '';
  let ownerBEmail = '';
  const password = 'Password123!';

  async function loginAs(email: string) {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password });
    expect(res.status).toBe(200);
    return extractCookies(res.headers['set-cookie']);
  }

  beforeAll(async () => {
    const env = parseApiEnv({ ...process.env, NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    const logger = createLogger('silent', 'api-test');

    adminDb = createDatabaseService({ databaseUrl: adminUrl, logger });
    appDb = createDatabaseService({ databaseUrl: appUrl, logger });
    authAuditDb = createDatabaseService({ databaseUrl: authAuditUrl, logger });
    platformAdminDb = createDatabaseService({ databaseUrl: platformAdminUrl, logger });
    ingestDb = createDatabaseService({ databaseUrl: ingestUrl, logger });
    await Promise.all([
      adminDb.connect(),
      appDb.connect(),
      authAuditDb.connect(),
      platformAdminDb.connect(),
      ingestDb.connect(),
    ]);

    const plan = await adminDb.client.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    const ownerRole = await adminDb.client.role.findFirstOrThrow({
      where: { tenantId: null, name: 'Tenant Owner' },
    });

    const [tA, tB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `ContactVal A ${suffix}`, slug: `cval-a-${suffix}`, planId: plan.id },
      }),
      adminDb.client.tenant.create({
        data: { name: `ContactVal B ${suffix}`, slug: `cval-b-${suffix}`, planId: plan.id },
      }),
    ]);
    createdTenantIds.push(tA.id, tB.id);

    ownerAEmail = `cval-a-${suffix}@example.com`;
    ownerBEmail = `cval-b-${suffix}@example.com`;
    const passwordHash = await hashPassword(password);
    const [uA, uB] = await Promise.all([
      adminDb.client.user.create({
        data: {
          email: ownerAEmail,
          passwordHash,
          name: 'Owner A',
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
      adminDb.client.user.create({
        data: {
          email: ownerBEmail,
          passwordHash,
          name: 'Owner B',
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
    ]);
    createdUserIds.push(uA.id, uB.id);

    await Promise.all([
      adminDb.client.tenantMembership.create({
        data: {
          tenantId: tA.id,
          userId: uA.id,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
      adminDb.client.tenantMembership.create({
        data: {
          tenantId: tB.id,
          userId: uB.id,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
    ]);

    app = createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      ingestDb,
    });
  });

  afterAll(async () => {
    await adminDb.client.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
    await adminDb.client.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await Promise.all([
      adminDb.disconnect(),
      appDb.disconnect(),
      authAuditDb.disconnect(),
      platformAdminDb.disconnect(),
      ingestDb.disconnect(),
    ]);
  });

  it('validates fields, normalizes phone, supports omitted/null optionals, blocks duplicates, and enforces tenant isolation', async () => {
    const cookiesA = await loginAs(ownerAEmail);
    const cookiesB = await loginAs(ownerBEmail);

    // 1. Missing required phone -> 400 with field-specific details
    const missingPhone = await request(app)
      .post('/api/v1/contacts')
      .set('Cookie', toCookieHeader(cookiesA))
      .set('X-CSRF-Token', cookiesA['wa_csrf']!)
      .send({ defaultCountryCode: '+91', name: 'No Phone' });
    expect(missingPhone.status).toBe(400);
    expect(missingPhone.body.error.code).toBe('VALIDATION_ERROR');
    expect(missingPhone.body.error.details[0].field).toBe('phone');

    // 2. Invalid phone number -> 400
    const badPhone = await request(app)
      .post('/api/v1/contacts')
      .set('Cookie', toCookieHeader(cookiesA))
      .set('X-CSRF-Token', cookiesA['wa_csrf']!)
      .send({ phone: 'abc-not-a-phone', defaultCountryCode: '+91' });
    expect(badPhone.status).toBe(400);

    // 3. Valid creation with optional fields omitted
    const validOmitted = await request(app)
      .post('/api/v1/contacts')
      .set('Cookie', toCookieHeader(cookiesA))
      .set('X-CSRF-Token', cookiesA['wa_csrf']!)
      .send({ phone: '9876543210', defaultCountryCode: ' +91 ' });
    expect(validOmitted.status).toBe(201);
    expect(validOmitted.body.data.phoneE164).toBe('+919876543210');
    const contactAId = validOmitted.body.data.id as string;

    // 4. Valid creation with optional name/email explicitly null
    const validNull = await request(app)
      .post('/api/v1/contacts')
      .set('Cookie', toCookieHeader(cookiesA))
      .set('X-CSRF-Token', cookiesA['wa_csrf']!)
      .send({ phone: '+919876543211', name: null, email: null, source: 'manual' });
    expect(validNull.status).toBe(201);
    expect(validNull.body.data.name).toBeNull();
    expect(validNull.body.data.email).toBeNull();

    // 5. Duplicate phone in same tenant -> 409 CONTACT_EXISTS
    const dupRes = await request(app)
      .post('/api/v1/contacts')
      .set('Cookie', toCookieHeader(cookiesA))
      .set('X-CSRF-Token', cookiesA['wa_csrf']!)
      .send({ phone: '+919876543210' });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe('CONTACT_EXISTS');

    // 6. Tenant isolation: Tenant B can create same phone in its own tenant, and cannot read Tenant A's contact
    const tenantBSamePhone = await request(app)
      .post('/api/v1/contacts')
      .set('Cookie', toCookieHeader(cookiesB))
      .set('X-CSRF-Token', cookiesB['wa_csrf']!)
      .send({ phone: '+919876543210' });
    expect(tenantBSamePhone.status).toBe(201);

    const crossRead = await request(app)
      .get(`/api/v1/contacts/${contactAId}`)
      .set('Cookie', toCookieHeader(cookiesB));
    expect(crossRead.status).toBe(404);
  });
});
