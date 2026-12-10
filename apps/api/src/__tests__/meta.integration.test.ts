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
import { decryptMetaCredential, encryptMetaCredential } from '../modules/meta/meta.credentials.js';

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
const ingestUrl = process.env['INGEST_DATABASE_URL']!;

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
  let ingestDb: DatabaseService;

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
    INGEST_DATABASE_URL: process.env['INGEST_DATABASE_URL']!,
    ACCESS_TOKEN_SECRET: 'test_only_access_token_secret_at_least_32_chars',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
    RATE_LIMIT_MAX_REQUESTS: '1000',
    META_APP_ID: '999888777666',
    META_APP_SECRET: 'meta_super_secret_app_secret_do_not_leak',
    META_EMBEDDED_SIGNUP_CONFIG_ID: '111222333444',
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
    ingestDb = createDatabaseService({ databaseUrl: ingestUrl, maxPoolSize: 2 });

    await Promise.all([
      adminDb.connect(),
      appDb.connect(),
      authAuditDb.connect(),
      platformAdminDb.connect(),
      ingestDb.connect(),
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
    await adminDb.client.webhookEvent.deleteMany({
      where: {
        OR: [
          { tenantId: { in: createdTenantIds } },
          { metaWabaId: { in: [`waba_${suffix}`, 'waba_999', `waba_mismatch_${suffix}`] } },
          { metaPhoneNumberId: { in: [`pn_${suffix}`, 'pn_888', `pn_unknown_${suffix}`] } },
        ],
      },
    });
    if (createdTenantIds.length > 0) {
      await adminDb.client.auditLog.deleteMany({ where: { tenantId: { in: createdTenantIds } } });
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

  function buildApp(
    mockClient: MetaGraphClient,
    metaWebhookDispatcher?: { enqueue: (payload: unknown, opts?: unknown) => Promise<void> },
    overrideIngestDb: DatabaseService | null = ingestDb,
  ) {
    return createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      ingestDb: overrideIngestDb ?? undefined,
      mailAdapter: new NoopMailAdapter(),
      metaClient: mockClient,
      metaWebhookDispatcher: metaWebhookDispatcher as never,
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
    expect(configRes.body.data.configured).toBe(true);
    expect(configRes.body.data.appId).toBe(env.META_APP_ID);
    expect(configRes.body.data.configId).toBe(env.META_EMBEDDED_SIGNUP_CONFIG_ID);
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
      ingestDb,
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

  it('durably persists, resolves tenant, quarantines mismatches, deduplicates concurrent deliveries, and recovers Redis outages', async () => {
    const enqueuedJobs: Array<{ webhookEventId: string; tenantId: string; eventType: string }> = [];
    let failRedis = false;
    const dispatcher = {
      enqueue: vi.fn(async (payload: unknown) => {
        if (failRedis) {
          throw new Error('Redis ECONNREFUSED');
        }
        enqueuedJobs.push(
          payload as { webhookEventId: string; tenantId: string; eventType: string },
        );
      }),
    };

    const app = buildApp(new MetaGraphClient({ graphApiVersion: 'v26.0' }), dispatcher);

    // Ensure Tenant A owns waba_${suffix} + pn_${suffix} (if not already present, create via adminDb)
    const existingWaba = await adminDb.client.whatsappBusinessAccount.findUnique({
      where: { metaWabaId: `waba_${suffix}` },
    });
    if (!existingWaba) {
      const createdWaba = await adminDb.client.whatsappBusinessAccount.create({
        data: {
          tenantId: tenantAId,
          metaWabaId: `waba_${suffix}`,
          displayName: 'Test WABA',
          status: 'CONNECTED',
        },
      });
      await adminDb.client.phoneNumber.create({
        data: {
          tenantId: tenantAId,
          wabaId: createdWaba.id,
          metaPhoneNumberId: `pn_${suffix}`,
          displayPhoneNumber: '+1 555-0199',
          status: 'CONNECTED',
        },
      });
    }

    // 1. Concurrent duplicate inbound text + media + status delivery -> persisted once, dispatched once
    const msgId = `wamid.durable_${suffix}`;
    const validPayload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: `waba_${suffix}`,
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: `pn_${suffix}` },
                messages: [
                  {
                    from: '919811112222',
                    id: msgId,
                    timestamp: '1733130300',
                    type: 'image',
                    image: { id: 'media_1', mime_type: 'image/jpeg' },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const validSig = `sha256=${createHmac('sha256', env.META_APP_SECRET!).update(validPayload).digest('hex')}`;

    const [dup1, dup2] = await Promise.all([
      request(app)
        .post('/api/v1/webhooks/meta')
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', validSig)
        .send(validPayload),
      request(app)
        .post('/api/v1/webhooks/meta')
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', validSig)
        .send(validPayload),
    ]);
    expect(dup1.status).toBe(200);
    expect(dup2.status).toBe(200);
    expect(dup1.body.data.accepted + dup2.body.data.accepted).toBe(1);
    expect(dup1.body.data.duplicates + dup2.body.data.duplicates).toBe(1);
    expect(enqueuedJobs).toHaveLength(1);
    expect(enqueuedJobs[0]?.tenantId).toBe(tenantAId);

    const persisted = await adminDb.client.webhookEvent.findUniqueOrThrow({
      where: {
        provider_eventKey: {
          provider: 'meta',
          eventKey: `msg:waba_${suffix}:pn_${suffix}:${msgId}`,
        },
      },
    });
    expect(persisted.tenantId).toBe(tenantAId);
    expect(persisted.status).toBe('PENDING');
    expect(persisted.dispatchedAt).not.toBeNull();

    // 2. Malformed payload rejected with 400
    const badBody = JSON.stringify({ invalid: true });
    const badSig = `sha256=${createHmac('sha256', env.META_APP_SECRET!).update(badBody).digest('hex')}`;
    const badRes = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', badSig)
      .send(badBody);
    expect(badRes.status).toBe(400);

    // 3. Unknown phone_number_id & WABA/phone mismatch -> QUARANTINED, not dispatched
    const quarantinePayload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: `waba_mismatch_${suffix}`,
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: `pn_${suffix}` },
                messages: [
                  { id: `wamid.mismatch_${suffix}`, type: 'text', timestamp: '1733130400' },
                ],
              },
            },
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: `pn_unknown_${suffix}` },
                messages: [
                  { id: `wamid.unknown_${suffix}`, type: 'text', timestamp: '1733130400' },
                ],
              },
            },
          ],
        },
      ],
    });
    const qSig = `sha256=${createHmac('sha256', env.META_APP_SECRET!).update(quarantinePayload).digest('hex')}`;
    const qRes = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', qSig)
      .send(quarantinePayload);
    expect(qRes.status).toBe(200);
    expect(qRes.body.data.quarantined).toBe(2);
    expect(enqueuedJobs).toHaveLength(1); // Neither quarantined event was dispatched!

    // 4. Redis outage -> persisted with dispatchedAt=null, then recovered by Platform Admin
    failRedis = true;
    const redisDownPayload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: `waba_${suffix}`,
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: `pn_${suffix}` },
                statuses: [
                  {
                    id: `wamid.redisdown_${suffix}`,
                    status: 'delivered',
                    timestamp: '1733130500',
                    recipient_id: '919811112222',
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const rdSig = `sha256=${createHmac('sha256', env.META_APP_SECRET!).update(redisDownPayload).digest('hex')}`;
    const rdRes = await request(app)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', rdSig)
      .send(redisDownPayload);
    expect(rdRes.status).toBe(200);
    expect(rdRes.body.data.pendingDispatchRecovery).toBe(1);

    // Redis comes back; authorized Platform Admin recovers pending dispatches & audit log is created
    failRedis = false;
    const adminCookies = await loginWithTenant(app, adminEmail);
    const recoverRes = await request(app)
      .post('/api/v1/platform-admin/webhooks/recover')
      .set('Cookie', toCookieHeader(adminCookies))
      .set('X-CSRF-Token', adminCookies['wa_csrf']!);
    expect(recoverRes.status).toBe(200);
    expect(recoverRes.body.data.recovered).toBeGreaterThanOrEqual(1);

    // Duplicate recovery attempt is idempotent (no duplicate dispatch for already-dispatched PENDING events)
    const secondRecoverRes = await request(app)
      .post('/api/v1/platform-admin/webhooks/recover')
      .set('Cookie', toCookieHeader(adminCookies))
      .set('X-CSRF-Token', adminCookies['wa_csrf']!);
    expect(secondRecoverRes.status).toBe(200);
    expect(secondRecoverRes.body.data.recovered).toBe(0);

    // Stale PROCESSING crash recovery: worker crashed mid-processing -> reclaimed to FAILED and re-dispatched
    const staleEvent = await adminDb.client.webhookEvent.create({
      data: {
        tenantId: tenantAId,
        provider: 'meta',
        eventKey: `stale_proc_${suffix}`,
        eventType: 'message',
        status: 'PROCESSING',
        attemptCount: 1,
        processingStartedAt: new Date(Date.now() - 10 * 60 * 1000),
        payloadJson: { kind: 'message', message: { id: 'stale1', type: 'text' } },
      },
    });
    const staleRecoverRes = await request(app)
      .post('/api/v1/platform-admin/webhooks/recover')
      .set('Cookie', toCookieHeader(adminCookies))
      .set('X-CSRF-Token', adminCookies['wa_csrf']!);
    expect(staleRecoverRes.status).toBe(200);
    expect(staleRecoverRes.body.data.staleReclaimed).toBe(1);
    expect(staleRecoverRes.body.data.recovered).toBeGreaterThanOrEqual(1);

    const recoveredStale = await adminDb.client.webhookEvent.findUniqueOrThrow({
      where: { id: staleEvent.id },
    });
    expect(recoveredStale.status).toBe('FAILED');
    expect(recoveredStale.processingStartedAt).toBeNull();
    expect(enqueuedJobs.some((j) => j.webhookEventId === staleEvent.id)).toBe(true);

    // 5. Ingestion DB unavailable -> fails closed (503), never returns 200 OK
    const noDbApp = buildApp(new MetaGraphClient({ graphApiVersion: 'v26.0' }), dispatcher, null);
    const noDbRes = await request(noDbApp)
      .post('/api/v1/webhooks/meta')
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature-256', rdSig)
      .send(redisDownPayload);
    expect(noDbRes.status).toBe(503);
  });

  it('persists and decrypts 282-character encrypted Meta access tokens (>255 chars) and shorter credentials in credential_ref', async () => {
    const encryptionSecret = env.META_TOKEN_ENCRYPTION_KEY ?? env.ACCESS_TOKEN_SECRET;
    const realisticToken = `EAA${'A'.repeat(279)}`;
    const shortToken = 'EAA_short_tok';
    expect(realisticToken.length).toBe(282);

    const encryptedLong = encryptMetaCredential(realisticToken, encryptionSecret);
    const encryptedShort = encryptMetaCredential(shortToken, encryptionSecret);
    expect(encryptedLong.length).toBeGreaterThan(255);
    expect(encryptedShort.length).toBeLessThan(255);

    const wabaLong = await appDb.withTenantContext(tenantAId, (tx) =>
      tx.whatsappBusinessAccount.create({
        data: {
          tenantId: tenantAId,
          metaWabaId: `waba_long_${suffix}`,
          displayName: 'Long Credential WABA',
          credentialRef: encryptedLong,
        },
      }),
    );

    const wabaShort = await appDb.withTenantContext(tenantAId, (tx) =>
      tx.whatsappBusinessAccount.create({
        data: {
          tenantId: tenantAId,
          metaWabaId: `waba_short_${suffix}`,
          displayName: 'Short Credential WABA',
          credentialRef: encryptedShort,
        },
      }),
    );

    const fetchedLong = await appDb.withTenantContext(tenantAId, (tx) =>
      tx.whatsappBusinessAccount.findUniqueOrThrow({ where: { id: wabaLong.id } }),
    );
    const fetchedShort = await appDb.withTenantContext(tenantAId, (tx) =>
      tx.whatsappBusinessAccount.findUniqueOrThrow({ where: { id: wabaShort.id } }),
    );

    expect(fetchedLong.credentialRef).toBe(encryptedLong);
    expect(decryptMetaCredential(fetchedLong.credentialRef, encryptionSecret)).toBe(realisticToken);
    expect(decryptMetaCredential(fetchedShort.credentialRef, encryptionSecret)).toBe(shortToken);
  });
});
