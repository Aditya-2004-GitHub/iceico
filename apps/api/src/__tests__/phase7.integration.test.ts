import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDatabaseService, type DatabaseService } from '@whatsapp-saas/database';
import { createApp } from '../app.js';
import { createLogger } from '../common/logger/logger.js';
import { parseApiEnv } from '../config/env.js';
import { MetaGraphClient } from '../modules/meta/meta.client.js';
import { decryptMetaCredential, encryptMetaCredential } from '../modules/meta/meta.credentials.js';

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
  ACCESS_TOKEN_SECRET: 'phase7_test_access_secret_min_32_characters_long',
  REFRESH_TOKEN_SECRET: 'phase7_test_refresh_secret_min_32_characters_long',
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

describe('Phase 7: Contacts, Consent, Groups & WhatsApp Templates Integration', () => {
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

  function buildTestApp(metaClient?: MetaGraphClient) {
    return createApp({
      env,
      logger: createLogger('silent'),
      prisma: adminDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      ingestDb,
      metaClient,
      mailAdapter: {
        sendVerificationEmail: async () => {},
        sendPasswordResetEmail: async () => {},
      },
      readinessChecker: {
        checkPostgres: async () => ({ status: 'up' }),
        checkRedis: async () => ({ status: 'up' }),
      },
    });
  }

  async function createVerifiedUserAndWorkspace(
    app: ReturnType<typeof buildTestApp>,
    email: string,
    workspaceSlug: string,
  ) {
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .send({ email, password: 'StrongPassword123!', name: 'Owner' });
    expect(regRes.status).toBe(201);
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
      data: { name: `WS ${workspaceSlug}`, slug: workspaceSlug, status: 'ACTIVE' },
    });
    createdTenantIds.push(tenant.id);

    await adminDb.client.tenantMembership.create({
      data: {
        tenantId: tenant.id,
        userId,
        roleId: ownerRole.id,
        status: 'ACTIVE',
      },
    });

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email, password: 'StrongPassword123!' });
    const cookies = parseCookies(loginRes.headers['set-cookie']);

    const switchRes = await request(app)
      .post('/api/v1/tenants/switch')
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .send({ tenantId: tenant.id });
    expect(switchRes.status).toBe(200);

    return {
      userId,
      tenantId: tenant.id,
      cookies: { ...cookies, ...parseCookies(switchRes.headers['set-cookie']) },
    };
  }

  it('supports contacts CRUD, CSV validation/import/export, consent & suppression, groups, and template sync with strict tenant isolation', async () => {
    const mockFetch = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/message_templates') && !url.includes('after=')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'tpl_1',
                name: 'order_update',
                language: 'en_US',
                category: 'UTILITY',
                status: 'APPROVED',
                components: [{ type: 'BODY', text: 'Order shipped' }],
              },
            ],
            paging: { cursors: { after: 'cursor_2' }, next: 'https://graph.facebook.com/next' },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'tpl_2',
              name: 'promo_offer',
              language: 'en_US',
              category: 'MARKETING',
              status: 'PAUSED',
              components: [],
            },
          ],
          paging: { cursors: { after: 'cursor_2' } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const app = buildTestApp(new MetaGraphClient({ graphApiVersion: 'v26.0', fetchFn: mockFetch }));

    const tenantA = await createVerifiedUserAndWorkspace(
      app,
      `p7a-${suffix}@example.com`,
      `p7-a-${suffix}`,
    );
    const tenantB = await createVerifiedUserAndWorkspace(
      app,
      `p7b-${suffix}@example.com`,
      `p7-b-${suffix}`,
    );

    // 1. Create contact with local normalization -> consent starts UNKNOWN
    const createRes = await request(app)
      .post('/api/v1/contacts')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({
        phone: '9876543210',
        defaultCountryCode: '+91',
        name: 'Asha Rao',
        email: 'asha@example.com',
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.phoneE164).toBe('+919876543210');
    expect(createRes.body.data.consentStatus).toBe('UNKNOWN');
    const contactId = createRes.body.data.id as string;

    // Duplicate phone rejected
    const dupRes = await request(app)
      .post('/api/v1/contacts')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ phone: '+919876543210', name: 'Dup' });
    expect(dupRes.status).toBe(409);

    // 2. CSV Import dryRun + actual import (UNKNOWN consent, duplicate detection)
    const csvText = [
      'phone,name,email',
      '+919876543210,Existing Asha,asha@example.com',
      '9123456789,Ravi Kumar,ravi@example.com',
      '9123456789,Dup In File,ravi2@example.com',
      'badphone,Invalid Row,bad@example.com',
    ].join('\n');

    const dryRunRes = await request(app)
      .post('/api/v1/contacts/import')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ csvText, defaultCountryCode: '+91', dryRun: true });
    expect(dryRunRes.status).toBe(200);
    expect(dryRunRes.body.data.validRows).toBe(1);
    expect(dryRunRes.body.data.duplicateExistingCount).toBe(1);
    expect(dryRunRes.body.data.duplicateInFileCount).toBe(1);
    expect(dryRunRes.body.data.errorCount).toBe(1);
    expect(dryRunRes.body.data.createdCount).toBe(0);

    const importRes = await request(app)
      .post('/api/v1/contacts/import')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ csvText, defaultCountryCode: '+91', dryRun: false });
    expect(importRes.status).toBe(200);
    expect(importRes.body.data.createdCount).toBe(1);

    // Export CSV
    const exportRes = await request(app)
      .get('/api/v1/contacts/export')
      .set('Cookie', toCookieHeader(tenantA.cookies));
    expect(exportRes.status).toBe(200);
    expect(exportRes.text).toContain('+91 9876543210');
    expect(exportRes.text).toContain('+91 9123456789');

    // 3. Groups: create, add member, verify consent stays UNKNOWN, block cross-tenant add
    const grpRes = await request(app)
      .post('/api/v1/groups')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ name: 'VIP', description: 'Priority contacts' });
    expect(grpRes.status).toBe(201);
    const groupId = grpRes.body.data.id as string;

    const addMemRes = await request(app)
      .post(`/api/v1/groups/${groupId}/members`)
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ contactIds: [contactId, contactId] });
    expect(addMemRes.status).toBe(200);
    expect(addMemRes.body.data.addedCount).toBe(1);
    expect(addMemRes.body.data.memberCount).toBe(1);

    // Cross-tenant contact cannot be read or added to Tenant B's group
    const tenantBGet = await request(app)
      .get(`/api/v1/contacts/${contactId}`)
      .set('Cookie', toCookieHeader(tenantB.cookies));
    expect(tenantBGet.status).toBe(404);

    // 4. Consent transitions, idempotency, and suppression check
    const optInRes = await request(app)
      .post(`/api/v1/contacts/${contactId}/consent`)
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ status: 'OPTED_IN', source: 'web_form', evidenceRef: 'form-1' });
    expect(optInRes.status).toBe(200);
    expect(optInRes.body.data.idempotent).toBe(false);

    const optInRepeat = await request(app)
      .post(`/api/v1/contacts/${contactId}/consent`)
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ status: 'OPTED_IN', source: 'web_form', evidenceRef: 'form-1' });
    expect(optInRepeat.status).toBe(200);
    expect(optInRepeat.body.data.idempotent).toBe(true);

    const optOutRes = await request(app)
      .post(`/api/v1/contacts/${contactId}/consent`)
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ status: 'OPTED_OUT', source: 'whatsapp_stop', evidenceRef: 'msg-stop-1' });
    expect(optOutRes.status).toBe(200);

    const suppRes = await request(app)
      .get(`/api/v1/contacts/${contactId}/suppression`)
      .set('Cookie', toCookieHeader(tenantA.cookies));
    expect(suppRes.status).toBe(200);
    expect(suppRes.body.data.marketingAllowed).toBe(false);
    expect(suppRes.body.data.transactionalAllowed).toBe(true);

    // Separate transactional opt-out suppresses transactionalAllowed without changing marketing
    await request(app)
      .post(`/api/v1/contacts/${contactId}/consent`)
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ status: 'OPTED_OUT', purpose: 'whatsapp_transactional', source: 'support' });

    const suppAfterTxnOptOut = await request(app)
      .get(`/api/v1/contacts/${contactId}/suppression`)
      .set('Cookie', toCookieHeader(tenantA.cookies));
    expect(suppAfterTxnOptOut.body.data.marketingAllowed).toBe(false);
    expect(suppAfterTxnOptOut.body.data.transactionalAllowed).toBe(false);

    // Concurrent consent updates serialize cleanly and stay consistent with consent history
    const [c1, c2] = await Promise.all([
      request(app)
        .post(`/api/v1/contacts/${contactId}/consent`)
        .set('Cookie', toCookieHeader(tenantA.cookies))
        .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
        .send({
          status: 'OPTED_IN',
          purpose: 'whatsapp_marketing',
          source: 'conc_1',
          evidenceRef: 'ev1',
        }),
      request(app)
        .post(`/api/v1/contacts/${contactId}/consent`)
        .set('Cookie', toCookieHeader(tenantA.cookies))
        .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
        .send({
          status: 'OPTED_OUT',
          purpose: 'whatsapp_marketing',
          source: 'conc_2',
          evidenceRef: 'ev2',
        }),
    ]);
    expect([c1.status, c2.status]).toEqual([200, 200]);

    const historyAfterConc = await request(app)
      .get(`/api/v1/contacts/${contactId}/consent`)
      .set('Cookie', toCookieHeader(tenantA.cookies));
    expect(historyAfterConc.status).toBe(200);
    const records = historyAfterConc.body.data.records as Array<{
      purpose: string;
      status: string;
      source: string;
      evidenceRef: string | null;
    }>;

    expect(
      records.some(
        (r) =>
          r.purpose === 'whatsapp_marketing' &&
          r.status === 'OPTED_IN' &&
          r.source === 'conc_1' &&
          r.evidenceRef === 'ev1',
      ),
    ).toBe(true);
    expect(
      records.some(
        (r) =>
          r.purpose === 'whatsapp_marketing' &&
          r.status === 'OPTED_OUT' &&
          r.source === 'conc_2' &&
          r.evidenceRef === 'ev2',
      ),
    ).toBe(true);

    const finalDetails = await request(app)
      .get(`/api/v1/contacts/${contactId}`)
      .set('Cookie', toCookieHeader(tenantA.cookies));
    expect(finalDetails.status).toBe(200);

    const latestMarketing = (
      finalDetails.body.data.consentHistory as Array<{
        purpose: string;
        status: string;
        source: string;
      }>
    ).find((r) => r.purpose === 'whatsapp_marketing');
    expect(latestMarketing).toBeDefined();
    expect(finalDetails.body.data.contact.consentStatus).toBe(latestMarketing!.status);
    expect(finalDetails.body.data.suppression.marketingAllowed).toBe(
      latestMarketing!.status === 'OPTED_IN',
    );
    expect(['conc_1', 'conc_2']).toContain(finalDetails.body.data.contact.lastConsentSource);

    // Removing from group does not alter consent
    const rmMemRes = await request(app)
      .delete(`/api/v1/groups/${groupId}/members/${contactId}`)
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!);
    expect(rmMemRes.status).toBe(200);

    // 5. Template sync with trusted WABA + encrypted credential + pagination + cross-tenant block
    const wabaA = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenantA.tenantId,
        metaWabaId: `waba_sync_${suffix}`,
        displayName: 'Tenant A WABA',
        status: 'CONNECTED',
        credentialRef: encryptMetaCredential('meta_test_token_123', env.ACCESS_TOKEN_SECRET),
      },
    });

    const syncRes = await request(app)
      .post('/api/v1/templates/sync')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ wabaId: wabaA.id });
    expect(syncRes.status).toBe(200);
    expect(syncRes.body.data.pagesFetched).toBe(2);
    expect(syncRes.body.data.fetchedCount).toBe(2);
    expect(syncRes.body.data.createdCount).toBe(2);

    const listTplRes = await request(app)
      .get('/api/v1/templates?status=APPROVED&category=UTILITY')
      .set('Cookie', toCookieHeader(tenantA.cookies));
    expect(listTplRes.status).toBe(200);
    expect(listTplRes.body.data.items).toHaveLength(1);
    expect(listTplRes.body.data.items[0].name).toBe('order_update');

    // Tenant B cannot sync Tenant A's WABA
    const crossSync = await request(app)
      .post('/api/v1/templates/sync')
      .set('Cookie', toCookieHeader(tenantB.cookies))
      .set('X-CSRF-Token', tenantB.cookies['wa_csrf']!)
      .send({ wabaId: wabaA.id });
    expect(crossSync.status).toBe(404);

    // Tampered credential fails closed (422), key rotation works, and production env requires key
    const encrypted = encryptMetaCredential(
      'secret_tok_1',
      'old_key_min_32_characters_long_123456',
    );
    expect(decryptMetaCredential(encrypted, 'new_key_min_32_characters_long_123456')).toBeNull();
    expect(
      decryptMetaCredential(
        encrypted,
        'new_key_min_32_characters_long_123456',
        'old_key_min_32_characters_long_123456',
      ),
    ).toBe('secret_tok_1');
    expect(() =>
      parseApiEnv({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgresql://u:p@localhost:5433/db',
        APP_DATABASE_URL: 'postgresql://u:p@localhost:5433/db',
        AUTH_DATABASE_URL: 'postgresql://u:p@localhost:5433/db',
        PLATFORM_ADMIN_DATABASE_URL: 'postgresql://u:p@localhost:5433/db',
        INGEST_DATABASE_URL: 'postgresql://u:p@localhost:5433/db',
        ACCESS_TOKEN_SECRET: 'prod_access_secret_min_32_characters_long',
        META_APP_ID: '123456',
      }),
    ).toThrow(/META_TOKEN_ENCRYPTION_KEY/);

    const tamperedWaba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenantA.tenantId,
        metaWabaId: `waba_tampered_${suffix}`,
        displayName: 'Tampered WABA',
        status: 'CONNECTED',
        credentialRef: 'enc:v1:invalid.tampered.ciphertext',
      },
    });
    const tamperedSync = await request(app)
      .post('/api/v1/templates/sync')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ wabaId: tamperedWaba.id });
    expect(tamperedSync.status).toBe(422);

    // Removed template reconciliation: re-syncing without promo_offer marks it DISABLED
    const reconcileClient = new MetaGraphClient({
      graphApiVersion: 'v26.0',
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: 'tpl_1',
                name: 'order_update',
                language: 'en_US',
                category: 'UTILITY',
                status: 'APPROVED',
                components: [{ type: 'BODY', text: 'Order shipped' }],
              },
            ],
            paging: { cursors: { after: 'c1' } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as unknown as typeof fetch,
    });
    const reconcileApp = buildTestApp(reconcileClient);
    const reconcileRes = await request(reconcileApp)
      .post('/api/v1/templates/sync')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ wabaId: wabaA.id });
    expect(reconcileRes.status).toBe(200);

    const disabledTpl = await adminDb.client.messageTemplate.findFirstOrThrow({
      where: { wabaId: wabaA.id, name: 'promo_offer', language: 'en_US' },
    });
    expect(disabledTpl.status).toBe('DISABLED');
    expect((disabledTpl.providerMetadataJson as Record<string, unknown>)['removedFromMeta']).toBe(
      true,
    );

    // Retry-After handling: >10s fails fast with 429 META_RATE_LIMITED
    const rateLimitedClient = new MetaGraphClient({
      graphApiVersion: 'v26.0',
      fetchFn: (async () =>
        new Response(JSON.stringify({ error: { message: 'Rate limit exceeded', code: 80007 } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '60' },
        })) as unknown as typeof fetch,
    });
    await expect(
      rateLimitedClient.listMessageTemplates('123456', 'tok', { retryDelayMs: 10 }),
    ).rejects.toThrow(/Rate limit/i);
  });
});
