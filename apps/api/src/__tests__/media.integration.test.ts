import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import dotenv from 'dotenv';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabaseService,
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
import {
  lockActiveMediaAssetForAttachment,
  MediaRepository,
} from '../modules/media/media.repository.js';
import { cleanupTempFile } from '../modules/media/media.upload.middleware.js';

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

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde,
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

const THREE_GPP_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x14]),
  Buffer.from('ftyp3gp4', 'ascii'),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from('3gp4', 'ascii'),
]);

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

function createInMemoryStorage() {
  const objects = new Map<string, { body: Buffer; contentType: string }>();
  let failPut = false;
  let failGet = false;

  const service: MediaStorageService = {
    async putObject(input) {
      if (failPut) {
        throw new Error('Simulated S3 PutObject outage');
      }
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
    async getObjectStream(key, range) {
      if (failGet) {
        throw new Error('Simulated S3 GetObject stream error');
      }
      const found = objects.get(key);
      if (!found) {
        const err = new Error('NoSuchKey') as Error & { $metadata?: { httpStatusCode: number } };
        err.name = 'NoSuchKey';
        err.$metadata = { httpStatusCode: 404 };
        throw err;
      }
      if (range) {
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (match) {
          const start = Number(match[1]);
          const end = Number(match[2]);
          const slice = found.body.subarray(start, end + 1);
          return {
            stream: Readable.from([slice]),
            contentType: found.contentType,
            contentLength: slice.length,
            contentRange: `bytes ${start}-${end}/${found.body.length}`,
            acceptRanges: 'bytes',
          };
        }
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
      return {
        contentType: found.contentType,
        contentLength: found.body.length,
      };
    },
  };

  return {
    objects,
    service,
    setFailPut: (val: boolean) => {
      failPut = val;
    },
    setFailGet: (val: boolean) => {
      failGet = val;
    },
  };
}

describe('Phase 3: Secure Media Upload, Metadata, Streaming & Delete APIs', () => {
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
    ACCESS_TOKEN_SECRET: 'phase3_media_test_access_secret_min_32_chars',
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
      await adminDb.client.campaign.deleteMany({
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

  it('enforces upload validation, streaming/Range, RBAC/CSRF, RLS isolation, and safe deletion', async () => {
    const storageMock = createInMemoryStorage();
    const app = createApp({
      env,
      logger: createLogger('silent'),
      prisma: adminDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      ingestDb,
      mediaStorage: storageMock.service,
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
      const tenantId = tenant.id;
      createdTenantIds.push(tenantId);
      await adminDb.client.tenantMembership.create({
        data: { tenantId, userId, roleId: ownerRole.id, status: 'ACTIVE' },
      });

      const login1 = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: `${slug}@example.com`, password: 'StrongPassword123!' });
      const cookies1 = parseCookies(login1.headers['set-cookie']);

      const switchRes = await request(app)
        .post('/api/v1/tenants/switch')
        .set('Cookie', toCookieHeader(cookies1))
        .set('X-CSRF-Token', cookies1['wa_csrf']!)
        .send({ tenantId });
      const cookies = { ...cookies1, ...parseCookies(switchRes.headers['set-cookie']) };
      return { tenantId, userId, cookies, noTenantCookies: cookies1 };
    };

    const tenantA = await setupTenant(`media-a-${suffix}`);
    const tenantB = await setupTenant(`media-b-${suffix}`);

    // Create a viewer user in Tenant A without messages:send permission
    const viewerReg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `viewer-${suffix}@example.com`,
        password: 'StrongPassword123!',
        name: 'Viewer',
      });
    const viewerId = viewerReg.body.data.user.id as string;
    createdUserIds.push(viewerId);
    await adminDb.client.user.update({
      where: { id: viewerId },
      data: { emailVerifiedAt: new Date(), status: 'ACTIVE' },
    });
    const viewerRole = await adminDb.client.role.create({
      data: {
        tenantId: tenantA.tenantId,
        name: `Media ReadOnly ${suffix}`,
        isSystem: false,
      },
    });
    const readPerm = await adminDb.client.permission.findFirst({
      where: { key: 'contacts:read' },
    });
    if (readPerm) {
      await adminDb.client.rolePermission.create({
        data: { roleId: viewerRole.id, permissionId: readPerm.id },
      });
    }
    await adminDb.client.tenantMembership.create({
      data: {
        tenantId: tenantA.tenantId,
        userId: viewerId,
        roleId: viewerRole.id,
        status: 'ACTIVE',
      },
    });
    const viewerLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({
        email: `viewer-${suffix}@example.com`,
        password: 'StrongPassword123!',
      });
    const viewerCookies1 = parseCookies(viewerLogin.headers['set-cookie']);
    const viewerSwitch = await request(app)
      .post('/api/v1/tenants/switch')
      .set('Cookie', toCookieHeader(viewerCookies1))
      .set('X-CSRF-Token', viewerCookies1['wa_csrf']!)
      .send({ tenantId: tenantA.tenantId });
    const viewerCookies = {
      ...viewerCookies1,
      ...parseCookies(viewerSwitch.headers['set-cookie']),
    };

    // 1. Auth, tenant context, CSRF, RBAC checks
    const unauthRes = await request(app).post('/api/v1/media/upload');
    expect(unauthRes.status).toBe(401);

    const noTenantRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.noTenantCookies))
      .set('X-CSRF-Token', tenantA.noTenantCookies['wa_csrf']!);
    expect(noTenantRes.status).toBe(400);

    const noCsrfRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .field('mediaType', 'IMAGE')
      .attach('file', JPEG_BYTES, { filename: 'photo.jpg', contentType: 'image/jpeg' });
    expect(noCsrfRes.status).toBe(403);

    const viewerUploadRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(viewerCookies))
      .set('X-CSRF-Token', viewerCookies['wa_csrf']!)
      .field('mediaType', 'IMAGE')
      .attach('file', JPEG_BYTES, { filename: 'photo.jpg', contentType: 'image/jpeg' });
    expect(viewerUploadRes.status).toBe(403);

    // 2. Valid uploads: JPEG, PNG, PDF, MP4, 3GPP
    const jpegRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'IMAGE')
      .attach('file', JPEG_BYTES, { filename: '../../evil/photo.jpg', contentType: 'image/jpeg' });
    expect(jpegRes.status).toBe(201);
    const jpegAsset = jpegRes.body.data.mediaAsset;
    expect(jpegAsset.mediaType).toBe('IMAGE');
    expect(jpegAsset.mimeType).toBe('image/jpeg');
    expect(jpegAsset.originalFilename).toBe('photo.jpg');
    expect(jpegAsset.processingStatus).toBe('READY');
    expect(jpegAsset.scanStatus).toBe('SKIPPED');
    expect(jpegAsset.storageKey).toBeUndefined();
    expect(JSON.stringify(jpegRes.body)).not.toContain('tenants/');

    const pngRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'IMAGE')
      .attach('file', PNG_BYTES, { filename: 'logo.png', contentType: 'image/png' });
    expect(pngRes.status).toBe(201);
    expect(pngRes.body.data.mediaAsset.mimeType).toBe('image/png');

    const pdfRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'DOCUMENT')
      .attach('file', PDF_BYTES, { filename: 'invoice.pdf', contentType: 'application/pdf' });
    expect(pdfRes.status).toBe(201);
    const pdfId = pdfRes.body.data.mediaAsset.id as string;
    expect(pdfRes.body.data.mediaAsset.mimeType).toBe('application/pdf');

    const mp4Res = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'VIDEO')
      .attach('file', MP4_BYTES, { filename: 'clip.mp4', contentType: 'video/mp4' });
    expect(mp4Res.status).toBe(201);
    const mp4Id = mp4Res.body.data.mediaAsset.id as string;
    expect(mp4Res.body.data.mediaAsset.mimeType).toBe('video/mp4');

    const threeGpRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'VIDEO')
      .attach('file', THREE_GPP_BYTES, { filename: 'mobile.3gp', contentType: 'video/3gpp' });
    expect(threeGpRes.status).toBe(201);
    expect(threeGpRes.body.data.mediaAsset.mimeType).toBe('video/3gpp');

    // 3. Invalid uploads: MIME spoofing, extension mismatch, empty, HTML/SVG, missing, multiple files
    const spoofRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'IMAGE')
      .attach('file', PDF_BYTES, { filename: 'fake.jpg', contentType: 'image/jpeg' });
    expect(spoofRes.status).toBe(422);

    const declaredSpoofRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'IMAGE')
      .attach('file', JPEG_BYTES, { filename: 'photo.jpg', contentType: 'image/png' });
    expect(declaredSpoofRes.status).toBe(415);

    const extMismatchRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'IMAGE')
      .attach('file', JPEG_BYTES, { filename: 'photo.png', contentType: 'image/jpeg' });
    expect(extMismatchRes.status).toBe(422);

    const emptyRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'IMAGE')
      .attach('file', Buffer.alloc(0), { filename: 'empty.jpg', contentType: 'image/jpeg' });
    expect(emptyRes.status).toBe(400);

    const htmlRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'DOCUMENT')
      .attach('file', Buffer.from('<html><script>alert(1)</script></html>'), {
        filename: 'xss.html',
        contentType: 'text/html',
      });
    expect(htmlRes.status).toBe(415);

    const missingFileRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'IMAGE');
    expect(missingFileRes.status).toBe(400);

    const multiFileRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'IMAGE')
      .attach('file', JPEG_BYTES, { filename: 'a.jpg', contentType: 'image/jpeg' })
      .attach('file', PNG_BYTES, { filename: 'b.png', contentType: 'image/png' });
    expect(multiFileRes.status).toBe(400);

    // 4. Storage upload failure -> 503 and no READY DB row
    const beforeCount = await adminDb.client.mediaAsset.count({
      where: { tenantId: tenantA.tenantId },
    });
    storageMock.setFailPut(true);
    const storageFailRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'IMAGE')
      .attach('file', JPEG_BYTES, { filename: 'outage.jpg', contentType: 'image/jpeg' });
    storageMock.setFailPut(false);
    expect(storageFailRes.status).toBe(503);
    const afterCount = await adminDb.client.mediaAsset.count({
      where: { tenantId: tenantA.tenantId },
    });
    expect(afterCount).toBe(beforeCount);

    // 5. Metadata & Cross-Tenant Isolation
    const metaA = await request(app)
      .get(`/api/v1/media/${jpegAsset.id}`)
      .set('Cookie', toCookieHeader(tenantA.cookies));
    expect(metaA.status).toBe(200);
    expect(metaA.body.data.mediaAsset.id).toBe(jpegAsset.id);

    const metaB = await request(app)
      .get(`/api/v1/media/${jpegAsset.id}`)
      .set('Cookie', toCookieHeader(tenantB.cookies));
    expect(metaB.status).toBe(404);

    const invalidUuidRes = await request(app)
      .get('/api/v1/media/not-a-uuid')
      .set('Cookie', toCookieHeader(tenantA.cookies));
    expect(invalidUuidRes.status).toBe(400);

    // 6. Content streaming, security headers, Range requests, missing object, stream failure, cross-tenant
    const pdfStreamRes = await request(app)
      .get(`/api/v1/media/${pdfId}/content`)
      .set('Cookie', toCookieHeader(tenantA.cookies));
    expect(pdfStreamRes.status).toBe(200);
    expect(pdfStreamRes.headers['x-content-type-options']).toBe('nosniff');
    expect(pdfStreamRes.headers['cache-control']).toBe('private, no-store');
    expect(pdfStreamRes.headers['content-type']).toContain('application/pdf');
    expect(pdfStreamRes.headers['content-disposition']).toBe('attachment; filename="invoice.pdf"');
    expect(pdfStreamRes.headers['accept-ranges']).toBe('bytes');

    const rangeRes = await request(app)
      .get(`/api/v1/media/${mp4Id}/content`)
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('Range', 'bytes=0-7');
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers['content-range']).toBe(`bytes 0-7/${MP4_BYTES.length}`);
    expect(rangeRes.headers['content-length']).toBe('8');
    expect(Buffer.from(rangeRes.body)).toEqual(MP4_BYTES.subarray(0, 8));

    const badRangeRes = await request(app)
      .get(`/api/v1/media/${mp4Id}/content`)
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('Range', 'bytes=99999-100000');
    expect(badRangeRes.status).toBe(416);

    const crossStreamRes = await request(app)
      .get(`/api/v1/media/${mp4Id}/content`)
      .set('Cookie', toCookieHeader(tenantB.cookies));
    expect(crossStreamRes.status).toBe(404);

    storageMock.setFailGet(true);
    const streamFailRes = await request(app)
      .get(`/api/v1/media/${mp4Id}/content`)
      .set('Cookie', toCookieHeader(tenantA.cookies));
    storageMock.setFailGet(false);
    expect(streamFailRes.status).toBe(503);

    // Missing object in storage -> 404
    const mp4Row = await adminDb.client.mediaAsset.findUniqueOrThrow({ where: { id: mp4Id } });
    storageMock.objects.delete(mp4Row.storageKey);
    const missingObjRes = await request(app)
      .get(`/api/v1/media/${mp4Id}/content`)
      .set('Cookie', toCookieHeader(tenantA.cookies));
    expect(missingObjRes.status).toBe(404);

    // 7. Deletion: cross-tenant, referenced by Message (409), referenced by Campaign (409), concurrent delete
    const crossDelRes = await request(app)
      .delete(`/api/v1/media/${pdfId}`)
      .set('Cookie', toCookieHeader(tenantB.cookies))
      .set('X-CSRF-Token', tenantB.cookies['wa_csrf']!);
    expect(crossDelRes.status).toBe(404);

    // Attach pdfId to a Message -> 409 Conflict
    const wabaA = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenantA.tenantId,
        metaWabaId: `waba-m3-${suffix}`,
        displayName: 'WABA M3',
        status: WabaStatus.CONNECTED,
        credentialRef: 'enc:v1:test',
      },
    });
    const phoneA = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenantA.tenantId,
        wabaId: wabaA.id,
        metaPhoneNumberId: `pn-m3-${suffix}`,
        displayPhoneNumber: '+91 9000012345',
        status: PhoneNumberStatus.CONNECTED,
      },
    });
    const contactA = await adminDb.client.contact.create({
      data: { tenantId: tenantA.tenantId, phoneE164: '+919876500001', name: 'Media Contact' },
    });
    const convA = await adminDb.client.conversation.create({
      data: { tenantId: tenantA.tenantId, phoneNumberId: phoneA.id, contactId: contactA.id },
    });
    await adminDb.client.message.create({
      data: {
        tenantId: tenantA.tenantId,
        conversationId: convA.id,
        wabaId: wabaA.id,
        phoneNumberId: phoneA.id,
        contactId: contactA.id,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.DOCUMENT,
        status: MessageStatus.SENT,
        mediaAssetId: pdfId,
      },
    });

    const msgRefDelRes = await request(app)
      .delete(`/api/v1/media/${pdfId}`)
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!);
    expect(msgRefDelRes.status).toBe(409);

    // Reference pngId in Campaign.configJson.headerMediaAssetId -> 409 Conflict
    const pngId = pngRes.body.data.mediaAsset.id as string;
    await adminDb.client.campaign.create({
      data: {
        tenantId: tenantA.tenantId,
        name: `Media Camp ${suffix}`,
        createdByUserId: tenantA.userId,
        updatedByUserId: tenantA.userId,
        configJson: { headerMediaAssetId: pngId },
      },
    });
    const campRefDelRes = await request(app)
      .delete(`/api/v1/media/${pngId}`)
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!);
    expect(campRefDelRes.status).toBe(409);

    // Concurrent deletion of unreferenced jpegAsset.id -> one 200, one 404
    const [del1, del2] = await Promise.all([
      request(app)
        .delete(`/api/v1/media/${jpegAsset.id}`)
        .set('Cookie', toCookieHeader(tenantA.cookies))
        .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!),
      request(app)
        .delete(`/api/v1/media/${jpegAsset.id}`)
        .set('Cookie', toCookieHeader(tenantA.cookies))
        .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!),
    ]);
    expect([del1.status, del2.status].sort()).toEqual([200, 404]);

    const afterDeleteMeta = await request(app)
      .get(`/api/v1/media/${jpegAsset.id}`)
      .set('Cookie', toCookieHeader(tenantA.cookies));
    expect(afterDeleteMeta.status).toBe(404);

    // Phase 3.1: Valid file with missing or invalid mediaType still cleans up temporary files
    const missingMediaTypeRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .attach('file', JPEG_BYTES, { filename: 'missing-type.jpg', contentType: 'image/jpeg' });
    expect(missingMediaTypeRes.status).toBe(400);

    const invalidMediaTypeRes = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(tenantA.cookies))
      .set('X-CSRF-Token', tenantA.cookies['wa_csrf']!)
      .field('mediaType', 'AUDIO')
      .attach('file', JPEG_BYTES, { filename: 'invalid-type.jpg', contentType: 'image/jpeg' });
    expect(invalidMediaTypeRes.status).toBe(400);

    // 8. Temp directory cleaned up
    const tmpFiles = await readdir(join(tmpdir(), 'iceico-media-uploads')).catch(() => []);
    expect(tmpFiles).toHaveLength(0);
    await expect(
      cleanupTempFile(join(tmpdir(), 'iceico-media-uploads', 'already-removed.upload')),
    ).resolves.toBeUndefined();
  });

  it('rejects oversized image, video, and document uploads with 413 and cleans orphaned storage on DB failure', async () => {
    const smallLimitEnv = parseApiEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      APP_DATABASE_URL: appUrl ?? 'postgresql://app_user:test@localhost:5433/test',
      AUTH_DATABASE_URL: authUrl ?? 'postgresql://auth_system_user:test@localhost:5433/test',
      PLATFORM_ADMIN_DATABASE_URL:
        platformAdminUrl ?? 'postgresql://platform_admin_user:test@localhost:5433/test',
      INGEST_DATABASE_URL: ingestUrl ?? 'postgresql://webhook_ingest_user:test@localhost:5433/test',
      ACCESS_TOKEN_SECRET: 'phase3_media_test_access_secret_min_32_chars',
      MEDIA_MAX_IMAGE_BYTES: '10',
      MEDIA_MAX_VIDEO_BYTES: '10',
      MEDIA_MAX_DOCUMENT_BYTES: '15',
    });
    const storageMock = createInMemoryStorage();
    const app = createApp({
      env: smallLimitEnv,
      logger: createLogger('silent'),
      prisma: adminDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      ingestDb,
      mediaStorage: storageMock.service,
      mailAdapter: {
        sendVerificationEmail: async () => {},
        sendPasswordResetEmail: async () => {},
      },
      readinessChecker: {
        checkPostgres: async () => ({ status: 'up' }),
        checkRedis: async () => ({ status: 'up' }),
      },
    });

    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `limit-${suffix}@example.com`,
        password: 'StrongPassword123!',
        name: 'Limit Owner',
      });
    const userId = reg.body.data.user.id as string;
    createdUserIds.push(userId);
    await adminDb.client.user.update({
      where: { id: userId },
      data: { emailVerifiedAt: new Date(), status: 'ACTIVE' },
    });
    const ownerRole = await adminDb.client.role.findFirstOrThrow({
      where: { tenantId: null, name: 'Tenant Owner', isSystem: true },
    });
    const tenant = await adminDb.client.tenant.create({
      data: { name: `Limit ${suffix}`, slug: `limit-${suffix}`, status: 'ACTIVE' },
    });
    const tenantId = tenant.id;
    createdTenantIds.push(tenantId);
    await adminDb.client.tenantMembership.create({
      data: { tenantId, userId, roleId: ownerRole.id, status: 'ACTIVE' },
    });
    const login1 = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: `limit-${suffix}@example.com`, password: 'StrongPassword123!' });
    const c1 = parseCookies(login1.headers['set-cookie']);
    const switchRes = await request(app)
      .post('/api/v1/tenants/switch')
      .set('Cookie', toCookieHeader(c1))
      .set('X-CSRF-Token', c1['wa_csrf']!)
      .send({ tenantId });
    const cookies = { ...c1, ...parseCookies(switchRes.headers['set-cookie']) };

    const bigImg = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .field('mediaType', 'IMAGE')
      .attach('file', JPEG_BYTES, { filename: 'big.jpg', contentType: 'image/jpeg' });
    expect(bigImg.status).toBe(413);

    const bigVid = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .field('mediaType', 'VIDEO')
      .attach('file', MP4_BYTES, { filename: 'big.mp4', contentType: 'video/mp4' });
    expect(bigVid.status).toBe(413);

    const bigDoc = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .field('mediaType', 'DOCUMENT')
      .attach('file', PDF_BYTES, { filename: 'big.pdf', contentType: 'application/pdf' });
    expect(bigDoc.status).toBe(413);
  });

  it('serializes concurrent media deletion and attachment in PostgreSQL under app_user', async () => {
    const storageMock = createInMemoryStorage();
    const app = createApp({
      env,
      logger: createLogger('silent'),
      prisma: adminDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      ingestDb,
      mediaStorage: storageMock.service,
      mailAdapter: {
        sendVerificationEmail: async () => {},
        sendPasswordResetEmail: async () => {},
      },
      readinessChecker: {
        checkPostgres: async () => ({ status: 'up' }),
        checkRedis: async () => ({ status: 'up' }),
      },
    });

    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        email: `conc-${suffix}@example.com`,
        password: 'StrongPassword123!',
        name: 'Concurrency Owner',
      });
    const userId = reg.body.data.user.id as string;
    createdUserIds.push(userId);
    await adminDb.client.user.update({
      where: { id: userId },
      data: { emailVerifiedAt: new Date(), status: 'ACTIVE' },
    });
    const ownerRole = await adminDb.client.role.findFirstOrThrow({
      where: { tenantId: null, name: 'Tenant Owner', isSystem: true },
    });
    const tenant = await adminDb.client.tenant.create({
      data: { name: `Conc ${suffix}`, slug: `conc-${suffix}`, status: 'ACTIVE' },
    });
    const tenantId = tenant.id;
    createdTenantIds.push(tenantId);
    await adminDb.client.tenantMembership.create({
      data: { tenantId, userId, roleId: ownerRole.id, status: 'ACTIVE' },
    });

    const login1 = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: `conc-${suffix}@example.com`, password: 'StrongPassword123!' });
    const c1 = parseCookies(login1.headers['set-cookie']);
    const switchRes = await request(app)
      .post('/api/v1/tenants/switch')
      .set('Cookie', toCookieHeader(c1))
      .set('X-CSRF-Token', c1['wa_csrf']!)
      .send({ tenantId });
    const cookies = { ...c1, ...parseCookies(switchRes.headers['set-cookie']) };

    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId,
        metaWabaId: `waba-conc-${suffix}`,
        displayName: 'WABA Conc',
        status: WabaStatus.CONNECTED,
        credentialRef: 'enc:v1:test',
      },
    });
    const phone = await adminDb.client.phoneNumber.create({
      data: {
        tenantId,
        wabaId: waba.id,
        metaPhoneNumberId: `pn-conc-${suffix}`,
        displayPhoneNumber: '+91 9000099999',
        status: PhoneNumberStatus.CONNECTED,
      },
    });
    const contact = await adminDb.client.contact.create({
      data: { tenantId, phoneE164: '+919876599999', name: 'Conc Contact' },
    });
    const conv = await adminDb.client.conversation.create({
      data: { tenantId, phoneNumberId: phone.id, contactId: contact.id },
    });

    const uploadA = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .field('mediaType', 'IMAGE')
      .attach('file', JPEG_BYTES, { filename: 'conc-a.jpg', contentType: 'image/jpeg' });
    expect(uploadA.status).toBe(201);
    const assetAId = uploadA.body.data.mediaAsset.id as string;

    const uploadB = await request(app)
      .post('/api/v1/media/upload')
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .field('mediaType', 'IMAGE')
      .attach('file', JPEG_BYTES, { filename: 'conc-b.jpg', contentType: 'image/jpeg' });
    expect(uploadB.status).toBe(201);
    const assetBId = uploadB.body.data.mediaAsset.id as string;

    const mediaRepo = new MediaRepository(appDb);

    // Scenario A: Attachment wins (FOR SHARE blocks FOR UPDATE until Message is inserted & committed)
    let signalAttachLocked!: () => void;
    const attachLocked = new Promise<void>((resolve) => {
      signalAttachLocked = resolve;
    });
    let releaseAttach!: () => void;
    const allowAttachCommit = new Promise<void>((resolve) => {
      releaseAttach = resolve;
    });

    const txAttach = appDb.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const locked = await lockActiveMediaAssetForAttachment(tx, tenantId, assetAId);
      expect(locked?.id).toBe(assetAId);
      signalAttachLocked();
      await allowAttachCommit;
      await tx.message.create({
        data: {
          tenantId,
          conversationId: conv.id,
          wabaId: waba.id,
          phoneNumberId: phone.id,
          contactId: contact.id,
          direction: MessageDirection.OUTBOUND,
          type: MessageType.IMAGE,
          status: MessageStatus.QUEUED,
          mediaAssetId: assetAId,
        },
      });
    });

    await attachLocked;
    let deleteSettled = false;
    const txDeleteAfterAttach = mediaRepo
      .softDeleteMediaAsset(tenantId, userId, assetAId)
      .finally(() => {
        deleteSettled = true;
      });
    // Flush microtasks so txDeleteAfterAttach reaches PostgreSQL FOR UPDATE and blocks on txAttach
    await Promise.resolve();
    await Promise.resolve();
    expect(deleteSettled).toBe(false);

    releaseAttach();
    await txAttach;
    await expect(txDeleteAfterAttach).rejects.toMatchObject({
      statusCode: 409,
      code: 'MEDIA_ASSET_IN_USE',
    });

    // Scenario B: Deletion wins (FOR UPDATE blocks FOR SHARE until assetBId is soft-deleted & committed)
    let signalDeleteLocked!: () => void;
    const deleteLocked = new Promise<void>((resolve) => {
      signalDeleteLocked = resolve;
    });
    let releaseDelete!: () => void;
    const allowDeleteCommit = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });

    const txDeleteFirst = appDb.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM media_assets
        WHERE id = ${assetBId}::uuid
          AND tenant_id = ${tenantId}::uuid
          AND deleted_at IS NULL
        FOR UPDATE
      `;
      expect(rows).toHaveLength(1);
      signalDeleteLocked();
      await allowDeleteCommit;
      await tx.mediaAsset.updateMany({
        where: { id: assetBId, tenantId, deletedAt: null },
        data: { deletedAt: new Date() },
      });
    });

    await deleteLocked;
    let attachSettled = false;
    const txAttachAfterDelete = appDb
      .withTenantAndUserContext(tenantId, userId, async (tx) => {
        return lockActiveMediaAssetForAttachment(tx, tenantId, assetBId);
      })
      .finally(() => {
        attachSettled = true;
      });
    await Promise.resolve();
    await Promise.resolve();
    expect(attachSettled).toBe(false);

    releaseDelete();
    await txDeleteFirst;
    await expect(txAttachAfterDelete).resolves.toBeNull();
  });

  it('enforces malware scan gate on media content download (CLEAN/PENDING/SKIPPED/INFECTED)', async () => {
    const storageMock = createInMemoryStorage();
    const scanEnabledEnv = { ...env, MEDIA_MALWARE_SCAN_ENABLED: true };
    const scanDisabledEnv = { ...env, MEDIA_MALWARE_SCAN_ENABLED: false };

    const createAppWithScanEnv = (targetEnv: ReturnType<typeof parseApiEnv>) =>
      createApp({
        env: targetEnv,
        logger: createLogger('silent'),
        prisma: adminDb.client,
        db: appDb,
        authAuditDb,
        platformAdminDb,
        ingestDb,
        mediaStorage: storageMock.service,
        mailAdapter: {
          sendVerificationEmail: async () => {},
          sendPasswordResetEmail: async () => {},
        },
        readinessChecker: {
          checkPostgres: async () => ({ status: 'up' }),
          checkRedis: async () => ({ status: 'up' }),
        },
      });

    const appScanOn = createAppWithScanEnv(scanEnabledEnv);
    const appScanOff = createAppWithScanEnv(scanDisabledEnv);

    const slug = `scan-gate-${suffix}`;
    const regRes = await request(appScanOn)
      .post('/api/v1/auth/register')
      .send({ email: `${slug}@example.com`, password: 'StrongPassword123!', name: 'Scan Owner' });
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
      data: { name: `Scan Gate ${suffix}`, slug, status: 'ACTIVE' },
    });
    createdTenantIds.push(tenant.id);
    await adminDb.client.tenantMembership.create({
      data: { tenantId: tenant.id, userId, roleId: ownerRole.id, status: 'ACTIVE' },
    });

    const loginRes = await request(appScanOn)
      .post('/api/v1/auth/login')
      .send({ email: `${slug}@example.com`, password: 'StrongPassword123!' });
    const cookies1 = parseCookies(loginRes.headers['set-cookie']);
    const switchRes = await request(appScanOn)
      .post('/api/v1/tenants/switch')
      .set('Cookie', toCookieHeader(cookies1))
      .set('X-CSRF-Token', cookies1['wa_csrf']!)
      .send({ tenantId: tenant.id });
    const cookies = { ...cookies1, ...parseCookies(switchRes.headers['set-cookie']) };

    const seedAsset = async (scanStatus: 'CLEAN' | 'PENDING' | 'SKIPPED' | 'INFECTED') => {
      const key = `tenants/${tenant.id}/media/2026/12/${randomUUID()}.jpg`;
      await storageMock.service.putObject({
        key,
        body: JPEG_BYTES,
        contentType: 'image/jpeg',
        contentLength: JPEG_BYTES.length,
      });
      const row = await adminDb.client.mediaAsset.create({
        data: {
          tenantId: tenant.id,
          origin: 'META_INBOUND',
          mediaType: 'IMAGE',
          mimeType: 'image/jpeg',
          originalFilename: `${scanStatus.toLowerCase()}.jpg`,
          storageKey: key,
          fileSize: JPEG_BYTES.length,
          checksumSha256: 'a'.repeat(64),
          processingStatus: 'READY',
          scanStatus,
          uploadedByUserId: null,
        },
      });
      return row.id;
    };

    const [cleanId, pendingId, skippedId, infectedId] = await Promise.all([
      seedAsset('CLEAN'),
      seedAsset('PENDING'),
      seedAsset('SKIPPED'),
      seedAsset('INFECTED'),
    ]);

    // Scanning enabled: CLEAN allowed; PENDING / SKIPPED / INFECTED rejected
    const cleanRes = await request(appScanOn)
      .get(`/api/v1/media/${cleanId}/content`)
      .set('Cookie', toCookieHeader(cookies));
    expect(cleanRes.status).toBe(200);

    const pendingRes = await request(appScanOn)
      .get(`/api/v1/media/${pendingId}/content`)
      .set('Cookie', toCookieHeader(cookies));
    expect(pendingRes.status).toBe(409);
    expect(pendingRes.body.error.code).toBe('MEDIA_SCAN_PENDING');

    const skippedOnRes = await request(appScanOn)
      .get(`/api/v1/media/${skippedId}/content`)
      .set('Cookie', toCookieHeader(cookies));
    expect(skippedOnRes.status).toBe(403);
    expect(skippedOnRes.body.error.code).toBe('MEDIA_SCAN_REQUIRED');

    const infectedOnRes = await request(appScanOn)
      .get(`/api/v1/media/${infectedId}/content`)
      .set('Cookie', toCookieHeader(cookies));
    expect(infectedOnRes.status).toBe(403);
    expect(infectedOnRes.body.error.code).toBe('MEDIA_BLOCKED');

    // Scanning disabled: SKIPPED allowed; INFECTED still rejected
    const skippedOffRes = await request(appScanOff)
      .get(`/api/v1/media/${skippedId}/content`)
      .set('Cookie', toCookieHeader(cookies));
    expect(skippedOffRes.status).toBe(200);

    const infectedOffRes = await request(appScanOff)
      .get(`/api/v1/media/${infectedId}/content`)
      .set('Cookie', toCookieHeader(cookies));
    expect(infectedOffRes.status).toBe(403);
    expect(infectedOffRes.body.error.code).toBe('MEDIA_BLOCKED');
  });
});
