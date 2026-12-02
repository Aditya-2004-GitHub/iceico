import { createHmac, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import dotenv from 'dotenv';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
import { MetaGraphClient } from '../modules/meta/meta.client.js';

if (
  !process.env['DATABASE_URL'] ||
  !process.env['APP_DATABASE_URL'] ||
  !process.env['AUTH_DATABASE_URL'] ||
  !process.env['PLATFORM_ADMIN_DATABASE_URL']
) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL']!;
const appUrl = process.env['APP_DATABASE_URL']!;
const authUrl = process.env['AUTH_DATABASE_URL']!;
const platformAdminUrl = process.env['PLATFORM_ADMIN_DATABASE_URL']!;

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

describe('Meta Embedded Signup, Tenant Isolation & Webhook Integration', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let authAuditDb: DatabaseService;
  let platformAdminDb: DatabaseService;

  const suffix = randomUUID().slice(0, 8);
  const password = 'StrongPassword123!';
  const createdUserIds: string[] = [];
  const createdTenantIds: string[] = [];

  const env = parseApiEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    APP_DATABASE_URL: appUrl,
    AUTH_DATABASE_URL: authUrl,
    PLATFORM_ADMIN_DATABASE_URL: platformAdminUrl,
    ACCESS_TOKEN_SECRET: 'test_only_access_token_secret_at_least_32_chars',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
    RATE_LIMIT_MAX_REQUESTS: '1000',
    META_APP_ID: '999888777666',
    META_APP_SECRET: 'meta_super_secret_app_secret_do_not_leak',
    META_CONFIG_ID: '111222333444',
    META_GRAPH_API_VERSION: 'v26.0',
    META_EMBEDDED_SIGNUP_VERSION: 'v4',
    META_WEBHOOK_VERIFY_TOKEN: 'meta_verify_token_secret_abc',
    META_OAUTH_REDIRECT_URI: 'http://localhost:4200/meta-setup',
  });
  const logger = createLogger('silent', 'meta-integration-test');

  let ownerAEmail: string;
  let ownerBEmail: string;
  let agentAEmail: string;
  let adminEmail: string;
  let tenantAId: string;
  let tenantBId: string;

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
    ownerAEmail = `meta-ownera-${suffix}@example.com`;
    ownerBEmail = `meta-ownerb-${suffix}@example.com`;
    agentAEmail = `meta-agenta-${suffix}@example.com`;
    adminEmail = `meta-admin-${suffix}@example.com`;

    const [uA, uB, uAgent, uAdmin] = await Promise.all([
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
      adminDb.client.user.create({
        data: {
          email: agentAEmail,
          passwordHash,
          name: 'Agent A',
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
      adminDb.client.user.create({
        data: {
          email: adminEmail,
          passwordHash,
          name: 'Platform Admin',
          status: UserStatus.ACTIVE,
          isPlatformAdmin: true,
          emailVerifiedAt: new Date(),
        },
      }),
    ]);
    createdUserIds.push(uA.id, uB.id, uAgent.id, uAdmin.id);

    const [tA, tB] = await Promise.all([
      adminDb.client.tenant.create({
        data: {
          name: `Meta Tenant A ${suffix}`,
          slug: `meta-a-${suffix}`,
          status: TenantStatus.ACTIVE,
        },
      }),
      adminDb.client.tenant.create({
        data: {
          name: `Meta Tenant B ${suffix}`,
          slug: `meta-b-${suffix}`,
          status: TenantStatus.ACTIVE,
        },
      }),
    ]);
    tenantAId = tA.id;
    tenantBId = tB.id;
    createdTenantIds.push(tenantAId, tenantBId);

    const [ownerRole, agentRole] = await Promise.all([
      adminDb.client.role.findFirstOrThrow({ where: { name: 'Tenant Owner', tenantId: null } }),
      adminDb.client.role.findFirstOrThrow({ where: { name: 'Agent', tenantId: null } }),
    ]);

    await Promise.all([
      adminDb.client.tenantMembership.create({
        data: {
          tenantId: tenantAId,
          userId: uA.id,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
      adminDb.client.tenantMembership.create({
        data: {
          tenantId: tenantBId,
          userId: uB.id,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
      adminDb.client.tenantMembership.create({
        data: {
          tenantId: tenantAId,
          userId: uAgent.id,
          roleId: agentRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
    ]);
  });

  afterAll(async () => {
    if (createdTenantIds.length > 0) {
      await adminDb.client.auditLog.deleteMany({ where: { tenantId: { in: createdTenantIds } } });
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

  function buildApp(mockClient: MetaGraphClient) {
    return createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      mailAdapter: new NoopMailAdapter(),
      metaClient: mockClient,
    });
  }

  async function loginWithTenant(app: ReturnType<typeof createApp>, email: string) {
    const loginRes = await request(app).post('/api/v1/auth/login').send({ email, password });
    expect(loginRes.status).toBe(200);
    return extractCookies(loginRes.headers['set-cookie']);
  }

  it('connects WABA & PhoneNumber for Tenant A, hides secrets, blocks cross-tenant conflict & access', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'secret_meta_token_never_expose' }), {
          status: 200,
        });
      }
      if (url.includes('/phone_numbers')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: `pn_${suffix}`,
                display_phone_number: '+1 555-0199',
                quality_rating: 'GREEN',
                status: 'CONNECTED',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ id: `waba_${suffix}`, name: 'Acme Test WABA', currency: 'USD' }),
        { status: 200 },
      );
    });

    const mockClient = new MetaGraphClient({
      graphApiVersion: env.META_GRAPH_API_VERSION,
      appId: env.META_APP_ID,
      appSecret: env.META_APP_SECRET,
      fetchFn: mockFetch,
    });
    const app = buildApp(mockClient);

    // 1. Agent without tenants:manage is denied
    const agentCookies = await loginWithTenant(app, agentAEmail);
    const agentRes = await request(app)
      .get('/api/v1/meta/embedded-signup/config')
      .set('Cookie', toCookieHeader(agentCookies));
    expect(agentRes.status).toBe(403);

    // 2. Owner A fetches config (zero secrets in payload)
    const ownerACookies = await loginWithTenant(app, ownerAEmail);
    const configRes = await request(app)
      .get('/api/v1/meta/embedded-signup/config')
      .set('Cookie', toCookieHeader(ownerACookies));
    expect(configRes.status).toBe(200);
    expect(configRes.body.data.appId).toBe(env.META_APP_ID);
    expect(JSON.stringify(configRes.body)).not.toContain(env.META_APP_SECRET!);
    expect(JSON.stringify(configRes.body)).not.toContain(env.META_WEBHOOK_VERIFY_TOKEN!);

    // 3. Owner A initiates session state & completes Embedded Signup FINISH callback
    const sessionRes = await request(app)
      .post('/api/v1/meta/embedded-signup/session')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!);
    expect(sessionRes.status).toBe(201);
    const stateA = sessionRes.body.data.state as string;

    const callbackRes = await request(app)
      .post('/api/v1/meta/embedded-signup/callback')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({
        state: stateA,
        event: 'FINISH',
        code: 'oauth_code_123456',
        wabaId: `waba_${suffix}`,
        phoneNumberId: `pn_${suffix}`,
      });
    expect(callbackRes.status).toBe(200);
    expect(callbackRes.body.data.status).toBe('connected');
    expect(callbackRes.body.data.waba.metaWabaId).toBe(`waba_${suffix}`);
    expect(JSON.stringify(callbackRes.body)).not.toContain('secret_meta_token_never_expose');

    const wabaDbId = callbackRes.body.data.waba.id as string;

    // 4. Tenant B cannot use Tenant A's state, cannot see Tenant A's assets, cannot claim same WABA
    const ownerBCookies = await loginWithTenant(app, ownerBEmail);
    const crossStateRes = await request(app)
      .post('/api/v1/meta/embedded-signup/callback')
      .set('Cookie', toCookieHeader(ownerBCookies))
      .set('X-CSRF-Token', ownerBCookies['wa_csrf']!)
      .send({
        state: stateA,
        event: 'FINISH',
        code: 'oauth_code_123456',
        wabaId: `waba_${suffix}`,
      });
    expect(crossStateRes.status).toBe(403);

    const listBRes = await request(app)
      .get('/api/v1/meta/assets')
      .set('Cookie', toCookieHeader(ownerBCookies));
    expect(listBRes.status).toBe(200);
    expect(listBRes.body.data.assets).toHaveLength(0);

    // Tenant B initiates its own state and tries to claim Tenant A's WABA -> 409 Conflict
    const sessionBRes = await request(app)
      .post('/api/v1/meta/embedded-signup/session')
      .set('Cookie', toCookieHeader(ownerBCookies))
      .set('X-CSRF-Token', ownerBCookies['wa_csrf']!);
    const stateB = sessionBRes.body.data.state as string;

    const conflictRes = await request(app)
      .post('/api/v1/meta/embedded-signup/callback')
      .set('Cookie', toCookieHeader(ownerBCookies))
      .set('X-CSRF-Token', ownerBCookies['wa_csrf']!)
      .send({
        state: stateB,
        event: 'FINISH',
        code: 'oauth_code_999999',
        wabaId: `waba_${suffix}`,
      });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe('WHATSAPP_ASSET_CONFLICT');

    // Tenant B cannot disconnect Tenant A's WABA
    const crossDeleteRes = await request(app)
      .delete(`/api/v1/meta/assets/${wabaDbId}`)
      .set('Cookie', toCookieHeader(ownerBCookies))
      .set('X-CSRF-Token', ownerBCookies['wa_csrf']!);
    expect(crossDeleteRes.status).toBe(404);

    // 5. Platform admin diagnostics restricted to platform admins
    const nonAdminDiag = await request(app)
      .post('/api/v1/meta/admin/diagnostics')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ accessToken: 'test_token_123456' });
    expect(nonAdminDiag.status).toBe(403);

    const adminCookies = await loginWithTenant(app, adminEmail);
    const adminMockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({ data: { is_valid: true, scopes: ['whatsapp_business_messaging'] } }),
        {
          status: 200,
        },
      ),
    );
    const adminApp = buildApp(
      new MetaGraphClient({
        graphApiVersion: 'v26.0',
        appId: env.META_APP_ID,
        appSecret: env.META_APP_SECRET,
        fetchFn: adminMockFetch,
      }),
    );
    const adminDiag = await request(adminApp)
      .post('/api/v1/meta/admin/diagnostics')
      .set('Cookie', toCookieHeader(adminCookies))
      .set('X-CSRF-Token', adminCookies['wa_csrf']!)
      .send({ accessToken: 'super_secret_temp_token_value' });
    expect(adminDiag.status).toBe(200);
    expect(adminDiag.body.data.diagnostics.tokenValidation.valid).toBe(true);
    expect(JSON.stringify(adminDiag.body)).not.toContain('super_secret_temp_token_value');
  });

  it('verifies GET and POST /api/v1/webhooks/meta challenge & raw-body HMAC signatures', async () => {
    const app = buildApp(new MetaGraphClient({ graphApiVersion: 'v26.0' }));

    const verifyOk = await request(app).get('/api/v1/webhooks/meta').query({
      'hub.mode': 'subscribe',
      'hub.verify_token': env.META_WEBHOOK_VERIFY_TOKEN,
      'hub.challenge': 'challenge_98765',
    });
    expect(verifyOk.status).toBe(200);
    expect(verifyOk.text).toBe('challenge_98765');

    const verifyBad = await request(app).get('/api/v1/webhooks/meta').query({
      'hub.mode': 'subscribe',
      'hub.verify_token': 'wrong_token',
      'hub.challenge': 'challenge_98765',
    });
    expect(verifyBad.status).toBe(403);

    const payload = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '1' }] });
    const sig = `sha256=${createHmac('sha256', env.META_APP_SECRET!).update(payload).digest('hex')}`;

    const postOk = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', sig)
      .send(payload);
    expect(postOk.status).toBe(200);
    expect(postOk.body.data.received).toBe(true);

    const postInvalidSig = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set(
        'X-Hub-Signature-256',
        'sha256=0000000000000000000000000000000000000000000000000000000000000000',
      )
      .send(payload);
    expect(postInvalidSig.status).toBe(401);

    // Representative inbound message + delivery status payloads with log redaction verification
    const chunks: string[] = [];
    const stream = new PassThrough();
    stream.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
    const spyLogger = createLogger('info', 'meta-webhook-integration', stream);
    const spyApp = createApp({
      env,
      logger: spyLogger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      mailAdapter: new NoopMailAdapter(),
      metaClient: new MetaGraphClient({ graphApiVersion: 'v26.0' }),
    });

    const inboundPayload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba_999',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: 'pn_888' },
                messages: [
                  {
                    from: '919811112222',
                    id: 'wamid.inbound_live_like',
                    timestamp: '1733130100',
                    type: 'text',
                    text: { body: 'Private inbound body' },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const inboundSig = `sha256=${createHmac('sha256', env.META_APP_SECRET!).update(inboundPayload).digest('hex')}`;
    const inboundRes = await request(spyApp)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', inboundSig)
      .send(inboundPayload);
    expect(inboundRes.status).toBe(200);
    expect(inboundRes.body.data.received).toBe(true);

    const statusPayload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba_999',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: 'pn_888' },
                statuses: [
                  {
                    id: 'wamid.status_live_like',
                    recipient_id: '919811112222',
                    status: 'delivered',
                    timestamp: '1733130200',
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const statusSig = `sha256=${createHmac('sha256', env.META_APP_SECRET!).update(statusPayload).digest('hex')}`;
    const statusRes = await request(spyApp)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', statusSig)
      .send(statusPayload);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.data.received).toBe(true);

    const combinedLogs = chunks.join('');
    expect(combinedLogs).toContain('wamid.inbound_live_like');
    expect(combinedLogs).toContain('wamid.status_live_like');
    expect(combinedLogs).not.toContain('Private inbound body');
    expect(combinedLogs).not.toContain('919811112222');
    expect(combinedLogs).not.toContain(env.META_APP_SECRET!);
  });
});
