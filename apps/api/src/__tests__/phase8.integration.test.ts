import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabaseService, type DatabaseService } from '@whatsapp-saas/database';
import { createApp } from '../app.js';
import { createLogger } from '../common/logger/logger.js';
import { parseApiEnv } from '../config/env.js';
import { MessagesRepository } from '../modules/messages/messages.repository.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];
const authUrl = process.env['AUTH_DATABASE_URL'];
const platformAdminUrl = process.env['PLATFORM_ADMIN_DATABASE_URL'];
const ingestUrl = process.env['INGEST_DATABASE_URL'];

const env = parseApiEnv({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  API_PORT: '3000',
  CORS_ORIGINS: 'http://localhost:4200',
  DATABASE_URL: adminUrl ?? 'postgresql://postgres:postgres@localhost:5433/test',
  APP_DATABASE_URL: appUrl ?? 'postgresql://app_user:test@localhost:5433/test',
  AUTH_DATABASE_URL: authUrl ?? 'postgresql://auth_system_user:test@localhost:5433/test',
  PLATFORM_ADMIN_DATABASE_URL:
    platformAdminUrl ?? 'postgresql://platform_admin_user:test@localhost:5433/test',
  INGEST_DATABASE_URL: ingestUrl ?? 'postgresql://webhook_ingest_user:test@localhost:5433/test',
  ACCESS_TOKEN_SECRET: 'phase8_test_access_secret_min_32_characters_long',
  REFRESH_TOKEN_SECRET: 'phase8_test_refresh_secret_min_32_characters_long',
  CSRF_COOKIE_NAME: 'wa_csrf',
  REFRESH_COOKIE_NAME: 'wa_refresh',
});

function parseCookies(setCookieHeader: string | string[] | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!setCookieHeader) return result;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const raw of list) {
    const [pair] = raw.split(';');
    if (!pair) continue;
    const eqIdx = pair.indexOf('=');
    if (eqIdx === -1) continue;
    result[pair.slice(0, eqIdx).trim()] = decodeURIComponent(pair.slice(eqIdx + 1).trim());
  }
  return result;
}

function toCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
}

describe('Phase 8: Core WhatsApp Messaging Engine Integration', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let authAuditDb: DatabaseService;
  let platformAdminDb: DatabaseService;
  let ingestDb: DatabaseService;
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    if (!adminUrl || !appUrl || !authUrl || !platformAdminUrl || !ingestUrl) {
      throw new Error('All PostgreSQL connection URLs are required');
    }
    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl });
    authAuditDb = createDatabaseService({ databaseUrl: authUrl });
    platformAdminDb = createDatabaseService({ databaseUrl: platformAdminUrl });
    ingestDb = createDatabaseService({ databaseUrl: ingestUrl });
    await Promise.all([
      adminDb.connect(),
      appDb.connect(),
      authAuditDb.connect(),
      platformAdminDb.connect(),
      ingestDb.connect(),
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
      ingestDb.disconnect(),
      platformAdminDb.disconnect(),
      authAuditDb.disconnect(),
      appDb.disconnect(),
      adminDb.disconnect(),
    ]);
  });

  it('validates outbound text/template creation, consent enforcement, idempotency, pagination, recovery, and tenant isolation', async () => {
    const enqueued: Array<{ messageId: string; tenantId: string; purpose: string }> = [];
    let failRedis = false;

    const app = createApp({
      env,
      logger: createLogger('silent'),
      prisma: adminDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      ingestDb,
      outboundMessageDispatcher: {
        enqueue: vi.fn(async (payload) => {
          if (failRedis) throw new Error('Redis unavailable');
          enqueued.push(payload);
        }),
      },
      mailAdapter: {
        sendVerificationEmail: async () => {},
        sendPasswordResetEmail: async () => {},
      },
      readinessChecker: {
        checkPostgres: async () => ({ status: 'up' }),
        checkRedis: async () => ({ status: 'up' }),
      },
    });

    const setupTenant = async (slug: string) => {
      const regRes = await request(app)
        .post('/api/v1/auth/register')
        .send({ email: `${slug}@example.com`, password: 'StrongPassword123!', name: 'Owner' });
      const userId = regRes.body.data.user.id as string;
      createdUserIds.push(userId);
      await adminDb.client.user.update({
        where: { id: userId },
        data: { emailVerifiedAt: new Date(), status: 'ACTIVE' },
      });
      const ownerRole = await adminDb.client.role.findFirstOrThrow({
        where: { tenantId: null, name: 'Tenant Owner', isSystem: true },
      });
      const tenant = await adminDb.client.tenant.create({
        data: { name: slug, slug, status: 'ACTIVE' },
      });
      createdTenantIds.push(tenant.id);
      await adminDb.client.tenantMembership.create({
        data: { tenantId: tenant.id, userId, roleId: ownerRole.id, status: 'ACTIVE' },
      });
      const loginRes = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: `${slug}@example.com`, password: 'StrongPassword123!' });
      const cookies = parseCookies(loginRes.headers['set-cookie']);
      const switchRes = await request(app)
        .post('/api/v1/tenants/switch')
        .set('Cookie', toCookieHeader(cookies))
        .set('X-CSRF-Token', cookies['wa_csrf']!)
        .send({ tenantId: tenant.id });
      return {
        tenantId: tenant.id,
        cookies: { ...cookies, ...parseCookies(switchRes.headers['set-cookie']) },
      };
    };

    const tenantA = await setupTenant(`p8a-${suffix}`);
    const tenantB = await setupTenant(`p8b-${suffix}`);

    const wabaA = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenantA.tenantId,
        metaWabaId: `p8_waba_a_${suffix}`,
        displayName: 'WABA A',
        status: 'CONNECTED',
      },
    });
    const phoneA = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenantA.tenantId,
        wabaId: wabaA.id,
        metaPhoneNumberId: `p8_pn_a_${suffix}`,
        displayPhoneNumber: '+91 98000 00001',
        status: 'CONNECTED',
      },
    });
    const approvedTpl = await adminDb.client.messageTemplate.create({
      data: {
        tenantId: tenantA.tenantId,
        wabaId: wabaA.id,
        name: 'order_shipped',
        language: 'en_US',
        category: 'UTILITY',
        status: 'APPROVED',
      },
    });
    const pendingTpl = await adminDb.client.messageTemplate.create({
      data: {
        tenantId: tenantA.tenantId,
        wabaId: wabaA.id,
        name: 'promo_pending',
        language: 'en_US',
        category: 'MARKETING',
        status: 'PENDING',
      },
    });

    const contactRes = await request(app)
      .post('/api/v1/contacts')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ phone: '+919876543210', name: 'Customer A' });
    const contactAId = contactRes.body.data.id as string;

    // 1. Marketing blocked when consent is UNKNOWN
    const mktUnknown = await request(app)
      .post('/api/v1/messages/text')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ contactId: contactAId, body: 'Promo', purpose: 'whatsapp_marketing' });
    expect(mktUnknown.status).toBe(422);

    // 2. Transactional allowed when consent is UNKNOWN; idempotency prevents duplicate
    const txnRes = await request(app)
      .post('/api/v1/messages/text')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .set('Idempotency-Key', `k1-${suffix}`)
      .send({
        contactId: contactAId,
        body: 'Order #1 confirmed',
        purpose: 'whatsapp_transactional',
      });
    expect(txnRes.status).toBe(202);
    expect(txnRes.body.data.message.status).toBe('QUEUED');
    expect(txnRes.body.data.dispatched).toBe(true);

    const txnDup = await request(app)
      .post('/api/v1/messages/text')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .set('Idempotency-Key', `k1-${suffix}`)
      .send({
        contactId: contactAId,
        body: 'Order #1 confirmed',
        purpose: 'whatsapp_transactional',
      });
    expect(txnDup.status).toBe(200);
    expect(txnDup.body.data.idempotent).toBe(true);
    expect(txnDup.body.data.message.id).toBe(txnRes.body.data.message.id);

    // 3. Unapproved template rejected; approved template accepted
    const badTplRes = await request(app)
      .post('/api/v1/messages/template')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ contactId: contactAId, templateId: pendingTpl.id });
    expect(badTplRes.status).toBe(422);

    const okTplRes = await request(app)
      .post('/api/v1/messages/template')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ contactId: contactAId, templateId: approvedTpl.id });
    expect(okTplRes.status).toBe(202);
    expect(okTplRes.body.data.message.type).toBe('TEMPLATE');

    // 3b. IMAGE-header template requires headerMediaAssetId and persists mediaAssetId
    const imgHeaderTpl = await adminDb.client.messageTemplate.create({
      data: {
        tenantId: tenantA.tenantId,
        wabaId: wabaA.id,
        metaTemplateId: `tpl-img-${suffix}`,
        name: `img_single_${suffix}`,
        language: 'en',
        category: 'UTILITY',
        status: 'APPROVED',
        componentsJson: [
          { type: 'HEADER', format: 'IMAGE' },
          { type: 'BODY', text: 'Hello!' },
        ],
      },
    });
    const missingImgHdrRes = await request(app)
      .post('/api/v1/messages/template')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ contactId: contactAId, templateId: imgHeaderTpl.id });
    expect(missingImgHdrRes.status).toBe(422);

    const headerAsset = await adminDb.client.mediaAsset.create({
      data: {
        tenantId: tenantA.tenantId,
        mediaType: 'IMAGE',
        origin: 'USER_UPLOAD',
        mimeType: 'image/png',
        originalFilename: 'single-hdr.png',
        storageKey: `tenants/${tenantA.tenantId}/single-hdr-${suffix}.png`,
        fileSize: 64,
        checksumSha256: `sha-single-${suffix}`,
        processingStatus: 'READY',
        scanStatus: 'SKIPPED',
      },
    });
    const okImgHdrRes = await request(app)
      .post('/api/v1/messages/template')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({
        contactId: contactAId,
        templateId: imgHeaderTpl.id,
        headerMediaAssetId: headerAsset.id,
      });
    expect(okImgHdrRes.status).toBe(202);
    expect(okImgHdrRes.body.data.message.mediaAssetId).toBe(headerAsset.id);

    // 4. Cross-tenant contact & phone & message access denied
    const crossContact = await request(app)
      .post('/api/v1/messages/text')
      .set('Cookie', toCookieHeader(tenantB.cookies))
      .set('X-CSRF-Token', tenantB.cookies['wa_csrf']!)
      .send({ contactId: contactAId, body: 'Cross', purpose: 'whatsapp_transactional' });
    expect(crossContact.status).toBe(404);

    const crossPhone = await request(app)
      .post('/api/v1/messages/text')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({
        contactId: contactAId,
        phoneNumberId: randomUUID(),
        body: 'Wrong phone',
        purpose: 'whatsapp_transactional',
      });
    expect(crossPhone.status).toBe(404);

    const crossMsgGet = await request(app)
      .get(`/api/v1/messages/${txnRes.body.data.message.id}`)
      .set('Cookie', toCookieHeader(tenantB.cookies));
    expect(crossMsgGet.status).toBe(404);

    // 5. Cursor pagination & contact history
    const listPage1 = await request(app)
      .get('/api/v1/messages?limit=1')
      .set('Cookie', toCookieHeader(tenantA.cookies));
    expect(listPage1.status).toBe(200);
    expect(listPage1.body.data.items).toHaveLength(1);
    expect(listPage1.body.data.hasMore).toBe(true);

    const contactMsgs = await request(app)
      .get(`/api/v1/contacts/${contactAId}/messages`)
      .set('Cookie', toCookieHeader(tenantA.cookies));
    expect(contactMsgs.status).toBe(200);
    expect(contactMsgs.body.data.items.length).toBeGreaterThanOrEqual(2);

    // 6. Redis outage persists QUEUED + outbox recovery dispatches when Redis returns
    failRedis = true;
    const outageRes = await request(app)
      .post('/api/v1/messages/text')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ contactId: contactAId, body: 'During outage', purpose: 'whatsapp_transactional' });
    expect(outageRes.status).toBe(202);
    expect(outageRes.body.data.dispatched).toBe(false);

    failRedis = false;
    const repo = new MessagesRepository(appDb);
    const rec = await repo.recoverTenantOutboundDispatches(tenantA.tenantId, {
      enqueue: async (p) => {
        enqueued.push(p);
      },
    });
    expect(rec.recovered).toBeGreaterThanOrEqual(1);
    expect(phoneA.id).toBeDefined();

    // 7. Worker crash recovery:
    //    - stale PROCESSING without wamid (crash after Meta accept before DB wamid save) -> UNKNOWN (never auto-resent!)
    //    - stale PROCESSING WITH wamid -> reconciled to SENT (never re-dispatched!)
    const staleNoWamid = await adminDb.client.message.create({
      data: {
        tenantId: tenantA.tenantId,
        conversationId: txnRes.body.data.message.conversationId,
        wabaId: wabaA.id,
        phoneNumberId: phoneA.id,
        contactId: contactAId,
        direction: 'OUTBOUND',
        type: 'TEXT',
        status: 'PROCESSING',
        attemptCount: 1,
        processingStartedAt: new Date(Date.now() - 10 * 60 * 1000),
        payloadJson: { body: 'Crash after accept before wamid save' },
      },
    });
    const staleWithWamid = await adminDb.client.message.create({
      data: {
        tenantId: tenantA.tenantId,
        conversationId: txnRes.body.data.message.conversationId,
        wabaId: wabaA.id,
        phoneNumberId: phoneA.id,
        contactId: contactAId,
        direction: 'OUTBOUND',
        type: 'TEXT',
        status: 'PROCESSING',
        attemptCount: 1,
        metaMessageId: `wamid.crash.${suffix}`,
        processingStartedAt: new Date(Date.now() - 10 * 60 * 1000),
        payloadJson: { body: 'Crash after accept' },
      },
    });

    const beforeCount = enqueued.length;
    const crashRec = await repo.recoverTenantOutboundDispatches(tenantA.tenantId, {
      enqueue: async (p) => {
        enqueued.push(p);
      },
    });
    expect(crashRec.staleReclaimed).toBe(2);
    const newlyEnqueued = enqueued.slice(beforeCount).map((e) => e.messageId);
    expect(newlyEnqueued).not.toContain(staleNoWamid.id);
    expect(newlyEnqueued).not.toContain(staleWithWamid.id);

    const ambiguousCrashRow = await adminDb.client.message.findUniqueOrThrow({
      where: { id: staleNoWamid.id },
    });
    expect(ambiguousCrashRow.status).toBe('UNKNOWN');
    expect(ambiguousCrashRow.failureCode).toBe('WORKER_CRASH_AMBIGUOUS');

    const reconciledRow = await adminDb.client.message.findUniqueOrThrow({
      where: { id: staleWithWamid.id },
    });
    expect(reconciledRow.status).toBe('SENT');

    // 8. CSRF missing -> 403
    const noCsrf = await request(app)
      .post('/api/v1/messages/text')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .send({ contactId: contactAId, body: 'No CSRF', purpose: 'whatsapp_transactional' });
    expect(noCsrf.status).toBe(403);
  });
});
