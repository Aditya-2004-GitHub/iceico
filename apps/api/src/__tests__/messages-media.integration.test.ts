import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import dotenv from 'dotenv';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ConsentStatus,
  createDatabaseService,
  MediaOrigin,
  MediaProcessingStatus,
  MediaScanStatus,
  MediaType,
  MessageDirection,
  MessageStatus,
  MessageType,
  PhoneNumberStatus,
  WabaStatus,
  type DatabaseService,
} from '@whatsapp-saas/database';
import type { MediaStorageService } from '@whatsapp-saas/shared-utils';
import { createApp } from '../app.js';
import { createLogger } from '../common/logger/logger.js';
import { parseApiEnv } from '../config/env.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];
const authUrl = process.env['AUTH_DATABASE_URL'];
const platformAdminUrl = process.env['PLATFORM_ADMIN_DATABASE_URL'];
const ingestUrl = process.env['INGEST_DATABASE_URL'];

const JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
  0x00, 0x48, 0x00, 0x00, 0xff, 0xd9,
]);

const PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n',
  'utf8',
);

const MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from('isomiso2mp41', 'ascii'),
]);

function parseCookies(setCookieHeader: string[] | string | undefined): Record<string, string> {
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

function createInMemoryStorage(): MediaStorageService {
  const objects = new Map<string, { body: Buffer; contentType: string }>();
  return {
    async putObject(input) {
      const chunks: Buffer[] = [];
      if (input.body instanceof Readable) {
        for await (const chunk of input.body) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
      } else {
        chunks.push(Buffer.from(input.body));
      }
      objects.set(input.key, {
        body: Buffer.concat(chunks),
        contentType: input.contentType,
      });
      return { key: input.key, eTag: '"mem-etag"' };
    },
    async getObjectStream(key) {
      const found = objects.get(key);
      if (!found) {
        const err = new Error('NoSuchKey');
        err.name = 'NoSuchKey';
        throw err;
      }
      return {
        stream: Readable.from([found.body]),
        contentType: found.contentType,
        contentLength: found.body.length,
        acceptRanges: 'bytes',
      };
    },
    async deleteObject(key) {
      objects.delete(key);
    },
    async headObject(key) {
      const found = objects.get(key);
      if (!found) return null;
      return { contentType: found.contentType, contentLength: found.body.length };
    },
  };
}

describe('Phase 4: Outbound Direct Media Messaging API', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let authAuditDb: DatabaseService;
  let platformAdminDb: DatabaseService;
  let ingestDb: DatabaseService;
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];

  const env = parseApiEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    APP_DATABASE_URL: appUrl ?? 'postgresql://app_user:test@localhost:5433/test',
    AUTH_DATABASE_URL: authUrl ?? 'postgresql://auth_system_user:test@localhost:5433/test',
    PLATFORM_ADMIN_DATABASE_URL:
      platformAdminUrl ?? 'postgresql://platform_admin_user:test@localhost:5433/test',
    INGEST_DATABASE_URL: ingestUrl ?? 'postgresql://webhook_ingest_user:test@localhost:5433/test',
    ACCESS_TOKEN_SECRET: 'phase4_media_msg_test_secret_min_32_chars',
    RATE_LIMIT_MAX_REQUESTS: '1000',
    AUTH_RATE_LIMIT_MAX_REQUESTS: '1000',
    MESSAGE_RATE_LIMIT_MAX_PER_MIN: '500',
  });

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
      await adminDb.client.message.deleteMany({
        where: { tenantId: { in: createdTenantIds } },
      });
      await adminDb.client.tenant.deleteMany({
        where: { id: { in: createdTenantIds } },
      });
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

  it('queues IMAGE, DOCUMENT, and VIDEO messages, enforces 24h CSW, consent, RLS, idempotency, and attachment lock', async () => {
    const enqueuedJobs: Array<{ messageId: string; tenantId: string; purpose: string }> = [];
    const app = createApp({
      env,
      logger: createLogger('silent'),
      prisma: adminDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      ingestDb,
      mediaStorage: createInMemoryStorage(),
      outboundMessageDispatcher: {
        enqueue: async (payload) => {
          enqueuedJobs.push(payload);
        },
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
        data: { name: `Tenant ${slug}`, slug, status: 'ACTIVE' },
      });
      createdTenantIds.push(tenant.id);
      await adminDb.client.tenantMembership.create({
        data: { tenantId: tenant.id, userId, roleId: ownerRole.id, status: 'ACTIVE' },
      });

      const login1 = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: `${slug}@example.com`, password: 'StrongPassword123!' });
      const cookies1 = parseCookies(login1.headers['set-cookie']);

      const switchRes = await request(app)
        .post('/api/v1/tenants/switch')
        .set('Cookie', toCookieHeader(cookies1))
        .set('X-CSRF-Token', cookies1['wa_csrf']!)
        .send({ tenantId: tenant.id });
      const cookies = { ...cookies1, ...parseCookies(switchRes.headers['set-cookie']) };

      const waba = await adminDb.client.whatsappBusinessAccount.create({
        data: {
          tenantId: tenant.id,
          metaWabaId: `waba_${slug}`,
          displayName: `WABA ${slug}`,
          status: WabaStatus.CONNECTED,
        },
      });
      const phone = await adminDb.client.phoneNumber.create({
        data: {
          tenantId: tenant.id,
          wabaId: waba.id,
          metaPhoneNumberId: `pn_${slug}`,
          displayPhoneNumber: '+15550009999',
          status: PhoneNumberStatus.CONNECTED,
        },
      });

      return { tenantId: tenant.id, userId, cookies, wabaId: waba.id, phoneId: phone.id };
    };

    const tenantA = await setupTenant(`p4-a-${suffix}`);
    const tenantB = await setupTenant(`p4-b-${suffix}`);

    // Create contacts in Tenant A:
    // 1. Contact with recent inbound message (within 24h CSW) & OPTED_IN
    const contactRecent = await adminDb.client.contact.create({
      data: {
        tenantId: tenantA.tenantId,
        phoneE164: '+919876540001',
        name: 'Recent Inbound Contact',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    const convRecent = await adminDb.client.conversation.create({
      data: {
        tenantId: tenantA.tenantId,
        phoneNumberId: tenantA.phoneId,
        contactId: contactRecent.id,
        lastMessageAt: new Date(),
      },
    });
    await adminDb.client.message.create({
      data: {
        tenantId: tenantA.tenantId,
        conversationId: convRecent.id,
        wabaId: tenantA.wabaId,
        phoneNumberId: tenantA.phoneId,
        contactId: contactRecent.id,
        direction: MessageDirection.INBOUND,
        type: MessageType.TEXT,
        status: MessageStatus.DELIVERED,
        purpose: 'whatsapp_transactional',
        payloadJson: { body: 'Hi there' },
        createdAt: new Date(Date.now() - 60 * 60 * 1000), // 1h ago
      },
    });

    // 2. Contact with expired inbound message (>24h ago)
    const contactExpired = await adminDb.client.contact.create({
      data: {
        tenantId: tenantA.tenantId,
        phoneE164: '+919876540002',
        name: 'Expired CSW Contact',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    const convExpired = await adminDb.client.conversation.create({
      data: {
        tenantId: tenantA.tenantId,
        phoneNumberId: tenantA.phoneId,
        contactId: contactExpired.id,
        lastMessageAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      },
    });
    await adminDb.client.message.create({
      data: {
        tenantId: tenantA.tenantId,
        conversationId: convExpired.id,
        wabaId: tenantA.wabaId,
        phoneNumberId: tenantA.phoneId,
        contactId: contactExpired.id,
        direction: MessageDirection.INBOUND,
        type: MessageType.TEXT,
        status: MessageStatus.DELIVERED,
        purpose: 'whatsapp_transactional',
        payloadJson: { body: 'Old message' },
        createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000),
      },
    });

    // 3. Contact with recent inbound but OPTED_OUT consent
    const contactOptedOut = await adminDb.client.contact.create({
      data: {
        tenantId: tenantA.tenantId,
        phoneE164: '+919876540003',
        name: 'Opted Out Contact',
        consentStatus: ConsentStatus.OPTED_OUT,
      },
    });
    await adminDb.client.consentRecord.create({
      data: {
        tenantId: tenantA.tenantId,
        contactId: contactOptedOut.id,
        purpose: 'whatsapp_transactional',
        status: ConsentStatus.OPTED_OUT,
        source: 'user_reply',
      },
    });
    const convOptedOut = await adminDb.client.conversation.create({
      data: {
        tenantId: tenantA.tenantId,
        phoneNumberId: tenantA.phoneId,
        contactId: contactOptedOut.id,
        lastMessageAt: new Date(),
      },
    });
    await adminDb.client.message.create({
      data: {
        tenantId: tenantA.tenantId,
        conversationId: convOptedOut.id,
        wabaId: tenantA.wabaId,
        phoneNumberId: tenantA.phoneId,
        contactId: contactOptedOut.id,
        direction: MessageDirection.INBOUND,
        type: MessageType.TEXT,
        status: MessageStatus.DELIVERED,
        purpose: 'whatsapp_transactional',
        payloadJson: { body: 'STOP' },
        createdAt: new Date(Date.now() - 10 * 60 * 1000),
      },
    });

    // Upload IMAGE, DOCUMENT, and VIDEO for Tenant A
    const uploadAsset = async (
      bytes: Buffer,
      filename: string,
      mimeType: string,
      mediaType: 'IMAGE' | 'DOCUMENT' | 'VIDEO',
    ): Promise<string> => {
      const res = await request(app)
        .post('/api/v1/media/upload')
        .set('Cookie', toCookieHeader(tenantA.cookies))
        .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
        .field('mediaType', mediaType)
        .attach('file', bytes, { filename, contentType: mimeType });
      expect(res.status).toBe(201);
      return res.body.data.mediaAsset.id as string;
    };

    const imageId = await uploadAsset(JPEG_BYTES, 'photo.jpg', 'image/jpeg', 'IMAGE');
    const docId = await uploadAsset(PDF_BYTES, 'invoice.pdf', 'application/pdf', 'DOCUMENT');
    const videoId = await uploadAsset(MP4_BYTES, 'clip.mp4', 'video/mp4', 'VIDEO');

    // Create a PENDING media asset in Tenant A (should not be attachable)
    const pendingAsset = await adminDb.client.mediaAsset.create({
      data: {
        tenantId: tenantA.tenantId,
        origin: MediaOrigin.USER_UPLOAD,
        mediaType: MediaType.IMAGE,
        mimeType: 'image/jpeg',
        originalFilename: 'pending.jpg',
        storageKey: `${tenantA.tenantId}/${randomUUID()}.jpg`,
        fileSize: 100,
        checksumSha256: 'a'.repeat(64),
        processingStatus: MediaProcessingStatus.PENDING,
        scanStatus: MediaScanStatus.SKIPPED,
        uploadedByUserId: tenantA.userId,
      },
    });

    // Create a READY media asset in Tenant B (cross-tenant isolation check)
    const tenantBAsset = await adminDb.client.mediaAsset.create({
      data: {
        tenantId: tenantB.tenantId,
        origin: MediaOrigin.USER_UPLOAD,
        mediaType: MediaType.IMAGE,
        mimeType: 'image/jpeg',
        originalFilename: 'other.jpg',
        storageKey: `${tenantB.tenantId}/${randomUUID()}.jpg`,
        fileSize: 100,
        checksumSha256: 'b'.repeat(64),
        processingStatus: MediaProcessingStatus.READY,
        scanStatus: MediaScanStatus.SKIPPED,
        uploadedByUserId: tenantB.userId,
      },
    });

    // 1. CSRF required
    const noCsrf = await request(app)
      .post('/api/v1/messages/media')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .send({ contactId: contactRecent.id, mediaAssetId: imageId });
    expect(noCsrf.status).toBe(403);

    // 2. 24-hour CSW expired rejected (422)
    const expiredRes = await request(app)
      .post('/api/v1/messages/media')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ contactId: contactExpired.id, mediaAssetId: imageId });
    expect(expiredRes.status).toBe(422);
    expect(expiredRes.body.error.code).toBe('CUSTOMER_SERVICE_WINDOW_EXPIRED');

    // 3. Opted-out contact rejected
    const optOutRes = await request(app)
      .post('/api/v1/messages/media')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({
        contactId: contactOptedOut.id,
        mediaAssetId: imageId,
        purpose: 'whatsapp_transactional',
      });
    expect(optOutRes.status).toBe(422);

    // 4. Non-READY asset rejected (404)
    const pendingRes = await request(app)
      .post('/api/v1/messages/media')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ contactId: contactRecent.id, mediaAssetId: pendingAsset.id });
    expect(pendingRes.status).toBe(404);

    // 5. Cross-tenant asset rejected (404)
    const crossTenantRes = await request(app)
      .post('/api/v1/messages/media')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({ contactId: contactRecent.id, mediaAssetId: tenantBAsset.id });
    expect(crossTenantRes.status).toBe(404);

    // 6. Send IMAGE, DOCUMENT, and VIDEO successfully (202 Accepted)
    const imgKey = `img-${randomUUID()}`;
    const imgRes = await request(app)
      .post('/api/v1/messages/media')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .set('Idempotency-Key', imgKey)
      .send({
        contactId: contactRecent.id,
        mediaAssetId: imageId,
        caption: 'Product photo',
      });
    expect(imgRes.status).toBe(202);
    expect(imgRes.body.data.idempotent).toBe(false);
    expect(imgRes.body.data.dispatched).toBe(true);
    expect(imgRes.body.data.message.type).toBe('IMAGE');
    expect(imgRes.body.data.message.status).toBe('QUEUED');
    expect(imgRes.body.data.message.mediaAssetId).toBe(imageId);
    expect(imgRes.body.data.message.caption).toBe('Product photo');
    expect(imgRes.body.data.message.payload['storageKey']).toBeUndefined();

    // Idempotent replay returns 200 OK without duplicating dispatch
    const imgReplay = await request(app)
      .post('/api/v1/messages/media')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .set('Idempotency-Key', imgKey)
      .send({
        contactId: contactRecent.id,
        mediaAssetId: imageId,
        caption: 'Product photo',
      });
    expect(imgReplay.status).toBe(200);
    expect(imgReplay.body.data.idempotent).toBe(true);
    expect(imgReplay.body.data.message.id).toBe(imgRes.body.data.message.id);

    const docRes = await request(app)
      .post('/api/v1/messages/media')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({
        contactId: contactRecent.id,
        mediaAssetId: docId,
        caption: 'Monthly invoice',
      });
    expect(docRes.status).toBe(202);
    expect(docRes.body.data.message.type).toBe('DOCUMENT');
    expect(docRes.body.data.message.mediaAssetId).toBe(docId);

    const vidRes = await request(app)
      .post('/api/v1/messages/media')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .send({
        contactId: contactRecent.id,
        mediaAssetId: videoId,
      });
    expect(vidRes.status).toBe(202);
    expect(vidRes.body.data.message.type).toBe('VIDEO');
    expect(vidRes.body.data.message.mediaAssetId).toBe(videoId);

    expect(enqueuedJobs).toHaveLength(3);

    // 7. Referenced media asset cannot be deleted (409 Conflict)
    const delInUse = await request(app)
      .delete(`/api/v1/media/${imageId}`)
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!);
    expect(delInUse.status).toBe(409);
    expect(delInUse.body.error.code).toBe('MEDIA_ASSET_IN_USE');
  });
});
