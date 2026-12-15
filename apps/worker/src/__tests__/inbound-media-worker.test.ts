import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import dotenv from 'dotenv';
import { UnrecoverableError } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createDatabaseService,
  type DatabaseService,
  MediaOrigin,
  MediaProcessingStatus,
  MediaScanStatus,
  MediaType,
  MessageDirection,
  MessageStatus,
  MessageType,
  PhoneNumberStatus,
  type Prisma,
  WabaStatus,
  WebhookEventStatus,
} from '@whatsapp-saas/database';
import type { MediaStorageService } from '@whatsapp-saas/shared-utils';
import { createWorkerLogger } from '../logger.js';
import { validateAndStreamInboundMediaToStorage } from '../media/inbound-media-stream.js';
import {
  createWorkerMetaSender,
  validateMetaMediaUrl,
  type WorkerMetaSender,
} from '../meta/meta-sender.js';
import {
  processInboundMediaJob,
  recoverPendingInboundMediaRequests,
  runInboundMediaRecoverySweep,
} from '../queues/media-processing.queue.js';
import { processMetaWebhookJob } from '../queues/meta-webhook.queue.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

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

const THREEGP_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftyp3gp5', 'ascii'),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from('3gp5isom', 'ascii'),
]);

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function createInMemoryMediaStorage(options?: { failPut?: boolean }): {
  storage: MediaStorageService;
  objects: Map<string, { body: Buffer; contentType: string }>;
  deletedKeys: string[];
} {
  const objects = new Map<string, { body: Buffer; contentType: string }>();
  const deletedKeys: string[] = [];
  const storage: MediaStorageService = {
    async putObject(input) {
      if (options?.failPut) {
        throw new Error('Simulated S3 putObject outage');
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
      deletedKeys.push(key);
      objects.delete(key);
    },
    async headObject(key) {
      const found = objects.get(key);
      if (!found) return null;
      return { contentType: found.contentType, contentLength: found.body.length };
    },
  };
  return { storage, objects, deletedKeys };
}

describe('Phase 5: Inbound WhatsApp Media Processing', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  const logger = createWorkerLogger('silent');

  beforeAll(async () => {
    if (!adminUrl || !appUrl) {
      throw new Error('DATABASE_URL and APP_DATABASE_URL are required');
    }
    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl });
    await Promise.all([adminDb.connect(), appDb.connect()]);
  });

  afterAll(async () => {
    if (createdTenantIds.length > 0) {
      await adminDb.client.webhookEvent.deleteMany({
        where: { tenantId: { in: createdTenantIds } },
      });
      await adminDb.client.messageEvent.deleteMany({
        where: { tenantId: { in: createdTenantIds } },
      });
      await adminDb.client.message.deleteMany({
        where: { tenantId: { in: createdTenantIds } },
      });
      await adminDb.client.mediaAsset.deleteMany({
        where: { tenantId: { in: createdTenantIds } },
      });
      await adminDb.client.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
    }
    await Promise.all([appDb.disconnect(), adminDb.disconnect()]);
  });

  it('validates Meta media URLs, metadata retrieval, authenticated download, redirects, and HTTP/network errors', async () => {
    expect(() =>
      validateMetaMediaUrl('https://lookaside.fbsbx.com/whatsapp/att/123'),
    ).not.toThrow();
    expect(() => validateMetaMediaUrl('https://scontent.xx.fbcdn.net/v/t62/media')).not.toThrow();
    expect(() => validateMetaMediaUrl('http://lookaside.fbsbx.com/att/123')).toThrow();
    expect(() => validateMetaMediaUrl('https://localhost/media')).toThrow();
    expect(() => validateMetaMediaUrl('https://127.0.0.1/media')).toThrow();
    expect(() => validateMetaMediaUrl('https://169.254.169.254/latest')).toThrow();
    expect(() => validateMetaMediaUrl('https://evil.example.com/media')).toThrow();
    expect(() => validateMetaMediaUrl('https://evilfbsbx.com/media')).toThrow();
    expect(() => validateMetaMediaUrl('https://lookaside.fbsbx.com:8443/whatsapp/att/123')).toThrow(
      /port/i,
    );
    expect(() =>
      validateMetaMediaUrl('https://lookaside.fbsbx.com:443/whatsapp/att/123'),
    ).not.toThrow();

    // Metadata + safe redirect + stream download
    const capturedAuthHeaders: string[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedAuthHeaders.push(headers['Authorization'] ?? '');

      if (url === 'https://graph.facebook.com/v27.0/media_123') {
        return new Response(
          JSON.stringify({
            id: 'media_123',
            url: 'https://lookaside.fbsbx.com/whatsapp/att/123',
            mime_type: 'image/jpeg',
            sha256: sha256Hex(JPEG_BYTES),
            file_size: JPEG_BYTES.length,
          }),
          { status: 200 },
        );
      }
      if (url === 'https://lookaside.fbsbx.com/whatsapp/att/123') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://scontent.xx.fbcdn.net/v/media_123.jpg' },
        });
      }
      if (url === 'https://scontent.xx.fbcdn.net/v/media_123.jpg') {
        return new Response(JPEG_BYTES, {
          status: 200,
          headers: {
            'content-type': 'image/jpeg',
            'content-length': String(JPEG_BYTES.length),
          },
        });
      }
      return new Response('Not found', { status: 404 });
    };

    const sender = createWorkerMetaSender('v27.0', fetchMock);
    const meta = await sender.getMediaMetadata!({
      mediaId: 'media_123',
      accessToken: 'super-secret-token',
    });
    expect(meta.mimeType).toBe('image/jpeg');
    expect(meta.fileSize).toBe(JPEG_BYTES.length);

    const dl = await sender.downloadMediaStream!({
      url: meta.url,
      accessToken: 'super-secret-token',
      maxBytes: 5 * 1024 * 1024,
    });
    expect(capturedAuthHeaders.every((h) => h === 'Bearer super-secret-token')).toBe(true);
    const chunks: Buffer[] = [];
    for await (const c of dl.stream) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    expect(Buffer.concat(chunks)).toEqual(JPEG_BYTES);

    // Untrusted redirect blocked before forwarding Bearer token
    const untrustedRedirectSender = createWorkerMetaSender(
      'v27.0',
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/steal-token' },
        }),
    );
    await expect(
      untrustedRedirectSender.downloadMediaStream!({
        url: 'https://lookaside.fbsbx.com/whatsapp/att/123',
        accessToken: 'tok',
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({ code: 'META_MEDIA_UNTRUSTED_HOST', category: 'PERMANENT' });

    // HTTP 401/403/404 on metadata vs download, 429, 5xx, timeout, network interrupt
    const statusSender = (status: number) =>
      createWorkerMetaSender('v27.0', async () => new Response('{}', { status }));
    await expect(
      statusSender(401).getMediaMetadata!({ mediaId: 'm', accessToken: 't' }),
    ).rejects.toMatchObject({ code: 'META_MEDIA_UNAUTHORIZED', category: 'PERMANENT' });
    await expect(
      statusSender(404).getMediaMetadata!({ mediaId: 'm', accessToken: 't' }),
    ).rejects.toMatchObject({ code: 'META_MEDIA_NOT_FOUND', category: 'PERMANENT' });
    await expect(
      statusSender(404).downloadMediaStream!({
        url: 'https://lookaside.fbsbx.com/a',
        accessToken: 't',
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({ code: 'META_MEDIA_URL_EXPIRED_OR_DENIED', category: 'TRANSIENT' });
    await expect(
      statusSender(429).downloadMediaStream!({
        url: 'https://lookaside.fbsbx.com/a',
        accessToken: 't',
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({ code: 'META_RATE_LIMITED', category: 'RATE_LIMITED' });
    await expect(
      statusSender(503).downloadMediaStream!({
        url: 'https://lookaside.fbsbx.com/a',
        accessToken: 't',
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({ code: 'META_API_TRANSIENT', category: 'TRANSIENT' });

    const timeoutSender = createWorkerMetaSender('v27.0', async () => {
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    });
    await expect(
      timeoutSender.downloadMediaStream!({
        url: 'https://lookaside.fbsbx.com/a',
        accessToken: 't',
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({ code: 'META_MEDIA_UPLOAD_TIMEOUT', category: 'TRANSIENT' });
  });

  it('validates JPEG, PNG, PDF, MP4, 3GPP, rejects bad signatures/sizes/checksums, and supports unknown-length streams', async () => {
    const limits = {
      maxImageBytes: 1024,
      maxDocumentBytes: 2048,
      maxVideoBytes: 2048,
    };
    const tenantId = randomUUID();
    const { storage, objects, deletedKeys } = createInMemoryMediaStorage();

    for (const [mediaType, bytes, mime, filename] of [
      [MediaType.IMAGE, JPEG_BYTES, 'image/jpeg', 'pic.jpg'],
      [MediaType.IMAGE, PNG_BYTES, 'image/png', 'pic.png'],
      [MediaType.DOCUMENT, PDF_BYTES, 'application/pdf', '../evil\\invoice.pdf'],
      [MediaType.VIDEO, MP4_BYTES, 'video/mp4', 'clip.mp4'],
      [MediaType.VIDEO, THREEGP_BYTES, 'video/3gpp', 'clip.3gp'],
    ] as const) {
      const res = await validateAndStreamInboundMediaToStorage({
        tenantId,
        mediaType,
        sourceStream: Readable.from([bytes.subarray(0, 6), bytes.subarray(6)]),
        storage,
        limits,
        expectedMetaMime: mime,
        expectedSha256: sha256Hex(bytes),
        originalFilename: filename,
      });
      expect(res.mimeType).toBe(mime);
      expect(res.fileSize).toBe(bytes.length);
      expect(res.storageKey.startsWith(`tenants/${tenantId}/media/`)).toBe(true);
      expect(objects.get(res.storageKey)?.body).toEqual(bytes);
    }

    // HTML/SVG/EXE rejected
    const htmlStream = Readable.from([Buffer.from('<html><script>alert(1)</script></html>')]);
    await expect(
      validateAndStreamInboundMediaToStorage({
        tenantId,
        mediaType: MediaType.DOCUMENT,
        sourceStream: htmlStream,
        storage,
        limits,
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA_SIGNATURE', category: 'PERMANENT' });
    expect(htmlStream.destroyed).toBe(true);

    // Mismatched Meta MIME vs detected MIME rejected
    await expect(
      validateAndStreamInboundMediaToStorage({
        tenantId,
        mediaType: MediaType.IMAGE,
        sourceStream: Readable.from([PDF_BYTES]),
        storage,
        limits,
        expectedMetaMime: 'image/jpeg',
      }),
    ).rejects.toMatchObject({ code: 'MEDIA_TYPE_MISMATCH', category: 'PERMANENT' });

    // Oversized Content-Length rejected before upload
    await expect(
      validateAndStreamInboundMediaToStorage({
        tenantId,
        mediaType: MediaType.IMAGE,
        sourceStream: Readable.from([JPEG_BYTES]),
        storage,
        limits,
        contentLength: 5000,
      }),
    ).rejects.toMatchObject({ code: 'MEDIA_FILE_TOO_LARGE', category: 'PERMANENT' });

    // Mid-stream size limit exceeded (without Content-Length) aborts cleanly
    const hugeChunk = Buffer.concat([JPEG_BYTES, Buffer.alloc(2000, 0x41)]);
    await expect(
      validateAndStreamInboundMediaToStorage({
        tenantId,
        mediaType: MediaType.IMAGE,
        sourceStream: Readable.from([hugeChunk.subarray(0, 20), hugeChunk.subarray(20)]),
        storage,
        limits,
      }),
    ).rejects.toMatchObject({ code: 'MEDIA_FILE_TOO_LARGE', category: 'PERMANENT' });

    // Empty stream rejected
    await expect(
      validateAndStreamInboundMediaToStorage({
        tenantId,
        mediaType: MediaType.IMAGE,
        sourceStream: Readable.from([]),
        storage,
        limits,
      }),
    ).rejects.toMatchObject({ code: 'EMPTY_MEDIA_FILE', category: 'PERMANENT' });

    // Incorrect SHA-256 deletes uploaded object
    const countBefore = deletedKeys.length;
    await expect(
      validateAndStreamInboundMediaToStorage({
        tenantId,
        mediaType: MediaType.IMAGE,
        sourceStream: Readable.from([JPEG_BYTES]),
        storage,
        limits,
        expectedSha256: '0'.repeat(64),
      }),
    ).rejects.toMatchObject({ code: 'MEDIA_CHECKSUM_MISMATCH', category: 'PERMANENT' });
    expect(deletedKeys.length).toBe(countBefore + 1);
  });

  it('processes inbound IMAGE/DOCUMENT/VIDEO webhooks, dispatches via OutboxEvent, enforces RLS, idempotency, concurrency, and orphan cleanup', async () => {
    const tenant = await adminDb.client.tenant.create({
      data: { name: `Inbound Media ${suffix}`, slug: `im-${suffix}`, status: 'ACTIVE' },
    });
    const otherTenant = await adminDb.client.tenant.create({
      data: { name: `Other Tenant ${suffix}`, slug: `im-other-${suffix}`, status: 'ACTIVE' },
    });
    createdTenantIds.push(tenant.id, otherTenant.id);

    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenant.id,
        metaWabaId: `waba_im_${suffix}`,
        displayName: 'Inbound Media WABA',
        status: WabaStatus.CONNECTED,
      },
    });
    const phone = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenant.id,
        wabaId: waba.id,
        metaPhoneNumberId: `pn_im_${suffix}`,
        displayPhoneNumber: '+15550007777',
        status: PhoneNumberStatus.CONNECTED,
      },
    });

    const enqueuedMediaJobs: Array<{ tenantId: string; messageId: string; jobId?: string }> = [];
    const mediaDispatcher = {
      enqueue: vi.fn(async (payload, opts) => {
        enqueuedMediaJobs.push({ ...payload, jobId: opts?.jobId });
      }),
    };

    const createInboundWh = async (key: string, msgPayload: Record<string, unknown>) =>
      adminDb.client.webhookEvent.create({
        data: {
          tenantId: tenant.id,
          provider: 'meta',
          eventKey: key,
          eventType: 'message',
          status: WebhookEventStatus.PENDING,
          payloadJson: {
            kind: 'message',
            wabaId: waba.metaWabaId,
            phoneNumberId: phone.metaPhoneNumberId,
            message: msgPayload,
          } as Prisma.InputJsonValue,
        },
      });

    const tsNow = String(Math.floor(Date.now() / 1000));
    const whImgCaption = await createInboundWh(`im-img-cap-${suffix}`, {
      id: `wamid.in.img1.${suffix}`,
      from: '919876540100',
      timestamp: tsNow,
      type: 'image',
      image: {
        id: 'meta_in_img_1',
        mime_type: 'image/jpeg',
        sha256: sha256Hex(JPEG_BYTES),
        caption: 'Front door photo',
      },
    });
    const whImgNoCaption = await createInboundWh(`im-img-nocap-${suffix}`, {
      id: `wamid.in.img2.${suffix}`,
      from: '919876540100',
      timestamp: tsNow,
      type: 'image',
      image: { id: 'meta_in_img_2', mime_type: 'image/png' },
    });
    const whDoc = await createInboundWh(`im-doc-${suffix}`, {
      id: `wamid.in.doc.${suffix}`,
      from: '919876540100',
      timestamp: tsNow,
      type: 'document',
      document: {
        id: 'meta_in_doc_1',
        mime_type: 'application/pdf',
        filename: 'report.pdf',
        caption: 'Monthly report',
      },
    });
    const whVid = await createInboundWh(`im-vid-${suffix}`, {
      id: `wamid.in.vid.${suffix}`,
      from: '919876540100',
      timestamp: tsNow,
      type: 'video',
      video: {
        id: 'meta_in_vid_1',
        mime_type: 'video/mp4',
        caption: 'Product demo',
      },
    });
    const whText = await createInboundWh(`im-txt-${suffix}`, {
      id: `wamid.in.txt.${suffix}`,
      from: '919876540100',
      timestamp: tsNow,
      type: 'text',
      text: { body: 'Hello support' },
    });
    const whAudio = await createInboundWh(`im-aud-${suffix}`, {
      id: `wamid.in.aud.${suffix}`,
      from: '919876540100',
      timestamp: tsNow,
      type: 'audio',
      audio: { id: 'meta_in_aud_1', mime_type: 'audio/ogg' },
    });

    for (const wh of [whImgCaption, whImgNoCaption, whDoc, whVid, whText, whAudio]) {
      await processMetaWebhookJob(
        appDb,
        { webhookEventId: wh.id, tenantId: tenant.id, provider: 'meta', eventType: 'message' },
        logger,
        { mediaDispatcher },
      );
    }

    // Only IMAGE/DOCUMENT/VIDEO triggered media-processing dispatch (TEXT and AUDIO did not)
    expect(enqueuedMediaJobs).toHaveLength(4);

    // Duplicate webhook delivery does not duplicate Message or OutboxEvent
    const dupWh = await createInboundWh(`im-img-cap-dup-${suffix}`, {
      id: `wamid.in.img1.${suffix}`,
      from: '919876540100',
      timestamp: tsNow,
      type: 'image',
      image: { id: 'meta_in_img_1', mime_type: 'image/jpeg', caption: 'Front door photo' },
    });
    await processMetaWebhookJob(
      appDb,
      { webhookEventId: dupWh.id, tenantId: tenant.id, provider: 'meta', eventType: 'message' },
      logger,
      { mediaDispatcher },
    );
    expect(enqueuedMediaJobs).toHaveLength(4);

    const imgMsg1 = await adminDb.client.message.findFirstOrThrow({
      where: { tenantId: tenant.id, metaMessageId: `wamid.in.img1.${suffix}` },
    });
    const imgMsg2 = await adminDb.client.message.findFirstOrThrow({
      where: { tenantId: tenant.id, metaMessageId: `wamid.in.img2.${suffix}` },
    });
    const docMsg = await adminDb.client.message.findFirstOrThrow({
      where: { tenantId: tenant.id, metaMessageId: `wamid.in.doc.${suffix}` },
    });
    const vidMsg = await adminDb.client.message.findFirstOrThrow({
      where: { tenantId: tenant.id, metaMessageId: `wamid.in.vid.${suffix}` },
    });
    const audioMsg = await adminDb.client.message.findFirstOrThrow({
      where: { tenantId: tenant.id, metaMessageId: `wamid.in.aud.${suffix}` },
    });

    expect(imgMsg1.caption).toBe('Front door photo');
    expect(imgMsg2.caption).toBeNull();
    expect(docMsg.caption).toBe('Monthly report');
    expect(vidMsg.caption).toBe('Product demo');
    expect(audioMsg.type).toBe(MessageType.AUDIO);
    expect(audioMsg.mediaAssetId).toBeNull();

    // Redis outage fallback: unpublished media.inbound.requested OutboxEvent recovered via sweep
    const whOutage = await createInboundWh(`im-outage-${suffix}`, {
      id: `wamid.in.outage.${suffix}`,
      from: '919876540100',
      timestamp: tsNow,
      type: 'image',
      image: { id: 'meta_in_img_outage', mime_type: 'image/jpeg' },
    });
    await processMetaWebhookJob(
      appDb,
      { webhookEventId: whOutage.id, tenantId: tenant.id, provider: 'meta', eventType: 'message' },
      logger,
      {
        mediaDispatcher: {
          enqueue: async () => {
            throw new Error('Redis temporarily unreachable');
          },
        },
      },
    );
    const outageMsg = await adminDb.client.message.findFirstOrThrow({
      where: { tenantId: tenant.id, metaMessageId: `wamid.in.outage.${suffix}` },
    });
    const recResult = await recoverPendingInboundMediaRequests(
      appDb,
      tenant.id,
      mediaDispatcher,
      logger,
    );
    expect(recResult.recovered).toBeGreaterThanOrEqual(1);
    expect(enqueuedMediaJobs.some((j) => j.messageId === outageMsg.id)).toBe(true);

    // Media processing worker: IMAGE, DOCUMENT, VIDEO + concurrency + duplicate + cross-tenant
    const { storage, objects, deletedKeys } = createInMemoryMediaStorage();
    const mediaCatalog: Record<string, { bytes: Buffer; mime: string }> = {
      meta_in_img_1: { bytes: JPEG_BYTES, mime: 'image/jpeg' },
      meta_in_doc_1: { bytes: PDF_BYTES, mime: 'application/pdf' },
      meta_in_vid_1: { bytes: MP4_BYTES, mime: 'video/mp4' },
      meta_in_img_2: { bytes: PNG_BYTES, mime: 'image/png' },
    };

    const sender: WorkerMetaSender = {
      sendTextMessage: vi.fn(async () => ({ messageId: 'unused' })),
      sendTemplateMessage: vi.fn(async () => ({ messageId: 'unused' })),
      getMediaMetadata: vi.fn(async ({ mediaId }) => {
        const entry = mediaCatalog[mediaId]!;
        return {
          id: mediaId,
          url: `https://lookaside.fbsbx.com/att/${mediaId}`,
          mimeType: entry.mime,
          sha256: sha256Hex(entry.bytes),
          fileSize: entry.bytes.length,
        };
      }),
      downloadMediaStream: vi.fn(async ({ url }) => {
        const id = url.split('/').pop()!;
        const entry = mediaCatalog[id]!;
        return {
          stream: Readable.from([entry.bytes]),
          contentType: entry.mime,
          contentLength: entry.bytes.length,
        };
      }),
    };

    const workerCfg = {
      nodeEnv: 'development',
      encryptionSecret: 'phase5_worker_test_secret_32_chars_min',
      testWabaId: waba.metaWabaId,
      testAccessToken: 'dev-test-token',
      malwareScanEnabled: false,
      mediaStorage: storage,
      limits: {
        maxImageBytes: 5 * 1024 * 1024,
        maxDocumentBytes: 100 * 1024 * 1024,
        maxVideoBytes: 16 * 1024 * 1024,
      },
    };

    // Process IMAGE, DOCUMENT, VIDEO
    for (const m of [imgMsg1, docMsg, vidMsg]) {
      const res = await processInboundMediaJob(
        appDb,
        { tenantId: tenant.id, messageId: m.id },
        sender,
        workerCfg,
        logger,
      );
      expect(res.outcome).toBe('processed');
    }

    const updatedDoc = await adminDb.client.message.findUniqueOrThrow({ where: { id: docMsg.id } });
    expect(updatedDoc.mediaAssetId).not.toBeNull();
    const docAsset = await adminDb.client.mediaAsset.findUniqueOrThrow({
      where: { id: updatedDoc.mediaAssetId! },
    });
    expect(docAsset.origin).toBe(MediaOrigin.META_INBOUND);
    expect(docAsset.mediaType).toBe(MediaType.DOCUMENT);
    expect(docAsset.mimeType).toBe('application/pdf');
    expect(docAsset.originalFilename).toBe('report.pdf');
    expect(docAsset.processingStatus).toBe(MediaProcessingStatus.READY);
    expect(docAsset.scanStatus).toBe(MediaScanStatus.SKIPPED);
    expect(docAsset.uploadedByUserId).toBeNull();
    expect(docAsset.storageKey.startsWith(`tenants/${tenant.id}/media/`)).toBe(true);
    expect(objects.get(docAsset.storageKey)?.body).toEqual(PDF_BYTES);

    // Duplicate BullMQ job returns skipped_idempotent without re-downloading
    const dupJobRes = await processInboundMediaJob(
      appDb,
      { tenantId: tenant.id, messageId: docMsg.id },
      sender,
      workerCfg,
      logger,
    );
    expect(dupJobRes.outcome).toBe('skipped_idempotent');

    // Cross-tenant RLS isolation: otherTenant cannot process tenant's message
    const crossTenantRes = await processInboundMediaJob(
      appDb,
      { tenantId: otherTenant.id, messageId: imgMsg2.id },
      sender,
      workerCfg,
      logger,
    );
    expect(crossTenantRes.outcome).toBe('skipped_idempotent');

    // Concurrent workers processing same imgMsg2: force both past initial check & upload so loser deletes its object
    let bothLoadedResolve!: () => void;
    const bothLoaded = new Promise<void>((resolve) => {
      bothLoadedResolve = resolve;
    });
    let concurrentMetadataCalls = 0;
    const raceSender: WorkerMetaSender = {
      ...sender,
      getMediaMetadata: async (input) => {
        concurrentMetadataCalls += 1;
        if (concurrentMetadataCalls === 2) {
          bothLoadedResolve();
        } else {
          await bothLoaded;
        }
        return sender.getMediaMetadata!(input);
      },
    };
    const [rA, rB] = await Promise.all([
      processInboundMediaJob(
        appDb,
        { tenantId: tenant.id, messageId: imgMsg2.id },
        raceSender,
        workerCfg,
        logger,
      ),
      processInboundMediaJob(
        appDb,
        { tenantId: tenant.id, messageId: imgMsg2.id },
        raceSender,
        workerCfg,
        logger,
      ),
    ]);
    expect([rA.outcome, rB.outcome].sort()).toEqual(['processed', 'skipped_idempotent']);
    expect(deletedKeys.length).toBeGreaterThanOrEqual(1);

    // S3 upload failure leaves no MediaAsset and keeps Message status DELIVERED
    const failStorage = createInMemoryMediaStorage({ failPut: true });
    await expect(
      processInboundMediaJob(
        appDb,
        { tenantId: tenant.id, messageId: outageMsg.id },
        {
          ...sender,
          getMediaMetadata: async () => ({
            id: 'meta_in_img_outage',
            url: 'https://lookaside.fbsbx.com/att/meta_in_img_1',
            mimeType: 'image/jpeg',
          }),
          downloadMediaStream: async () => ({
            stream: Readable.from([JPEG_BYTES]),
            contentType: 'image/jpeg',
            contentLength: JPEG_BYTES.length,
          }),
        },
        { ...workerCfg, mediaStorage: failStorage.storage },
        logger,
        undefined,
        5,
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    const afterFailOutage = await adminDb.client.message.findUniqueOrThrow({
      where: { id: outageMsg.id },
    });
    expect(afterFailOutage.status).toBe(MessageStatus.DELIVERED);
    expect(afterFailOutage.mediaAssetId).toBeNull();
  });

  it('rejects Content-Length mismatches, deletes uploaded objects on DB failure, and runs distributed recovery sweep safely', async () => {
    const limits = {
      maxImageBytes: 5 * 1024 * 1024,
      maxDocumentBytes: 100 * 1024 * 1024,
      maxVideoBytes: 16 * 1024 * 1024,
    };
    const { storage, deletedKeys } = createInMemoryMediaStorage();
    const putSpy = vi.spyOn(storage, 'putObject');
    const hugeHeaderAndBody = Buffer.concat([JPEG_BYTES, Buffer.alloc(5000, 0x2a)]);
    const multiChunk = () =>
      Readable.from([hugeHeaderAndBody.subarray(0, 4200), hugeHeaderAndBody.subarray(4200)]);

    // 1. Unknown-length stream does not pass untrusted contentLength and succeeds
    await expect(
      validateAndStreamInboundMediaToStorage({
        tenantId: randomUUID(),
        mediaType: MediaType.IMAGE,
        sourceStream: multiChunk(),
        storage,
        limits,
      }),
    ).resolves.toMatchObject({ fileSize: hugeHeaderAndBody.length, mimeType: 'image/jpeg' });
    expect(putSpy).toHaveBeenLastCalledWith(expect.objectContaining({ contentLength: undefined }));

    // 2. Content-Length smaller than actual stream fails and deletes uploaded object
    const delBeforeSmall = deletedKeys.length;
    await expect(
      validateAndStreamInboundMediaToStorage({
        tenantId: randomUUID(),
        mediaType: MediaType.IMAGE,
        sourceStream: multiChunk(),
        storage,
        limits,
        contentLength: 100,
      }),
    ).rejects.toMatchObject({ code: 'MEDIA_CONTENT_LENGTH_MISMATCH', category: 'PERMANENT' });
    expect(deletedKeys.length).toBe(delBeforeSmall + 1);

    // 3. Content-Length larger than actual stream fails and deletes uploaded object
    const delBeforeLarge = deletedKeys.length;
    await expect(
      validateAndStreamInboundMediaToStorage({
        tenantId: randomUUID(),
        mediaType: MediaType.IMAGE,
        sourceStream: multiChunk(),
        storage,
        limits,
        contentLength: hugeHeaderAndBody.length + 500,
      }),
    ).rejects.toMatchObject({ code: 'MEDIA_CONTENT_LENGTH_MISMATCH', category: 'PERMANENT' });
    expect(deletedKeys.length).toBe(delBeforeLarge + 1);

    // 4. Post-upload DB transaction failure deletes the uploaded storage object
    const tenant = await adminDb.client.tenant.create({
      data: { name: `Sweep ${suffix}`, slug: `swp-${suffix}`, status: 'ACTIVE' },
    });
    createdTenantIds.push(tenant.id);
    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenant.id,
        metaWabaId: `waba_swp_${suffix}`,
        displayName: 'Sweep WABA',
        status: WabaStatus.CONNECTED,
      },
    });
    const phone = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenant.id,
        wabaId: waba.id,
        metaPhoneNumberId: `pn_swp_${suffix}`,
        displayPhoneNumber: '+15550008888',
        status: PhoneNumberStatus.CONNECTED,
      },
    });
    const contact = await adminDb.client.contact.create({
      data: { tenantId: tenant.id, phoneE164: '+919876540199' },
    });
    const conv = await adminDb.client.conversation.create({
      data: { tenantId: tenant.id, phoneNumberId: phone.id, contactId: contact.id },
    });
    const msgDbFail = await adminDb.client.message.create({
      data: {
        tenantId: tenant.id,
        conversationId: conv.id,
        wabaId: waba.id,
        phoneNumberId: phone.id,
        contactId: contact.id,
        direction: MessageDirection.INBOUND,
        type: MessageType.IMAGE,
        status: MessageStatus.DELIVERED,
        purpose: 'whatsapp_inbound',
        metaMessageId: `wamid.dbfail.${suffix}`,
        payloadJson: { image: { id: 'meta_dbfail', mime_type: 'image/jpeg' } },
      },
    });

    const originalWithTenantContext = appDb.withTenantContext.bind(appDb);
    let contextCalls = 0;
    const dbFailProxy = new Proxy(appDb, {
      get(target, prop, receiver) {
        if (prop === 'withTenantContext') {
          return async (tid: string, fn: (tx: unknown) => Promise<unknown>) => {
            contextCalls += 1;
            if (contextCalls === 2) {
              throw new Error('Simulated DB commit failure after S3 upload');
            }
            return originalWithTenantContext(tid, fn as never);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const delBeforeDbFail = deletedKeys.length;
    await expect(
      processInboundMediaJob(
        dbFailProxy,
        { tenantId: tenant.id, messageId: msgDbFail.id },
        {
          sendTextMessage: vi.fn(),
          sendTemplateMessage: vi.fn(),
          getMediaMetadata: async () => ({
            id: 'meta_dbfail',
            url: 'https://lookaside.fbsbx.com/att/dbfail',
            mimeType: 'image/jpeg',
          }),
          downloadMediaStream: async () => ({
            stream: Readable.from([JPEG_BYTES]),
            contentType: 'image/jpeg',
            contentLength: JPEG_BYTES.length,
          }),
        },
        {
          nodeEnv: 'development',
          encryptionSecret: 'phase5_worker_test_secret_32_chars_min',
          testWabaId: waba.metaWabaId,
          testAccessToken: 'dev-test-token',
          malwareScanEnabled: false,
          mediaStorage: storage,
          limits,
        },
        logger,
        undefined,
        5,
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(deletedKeys.length).toBe(delBeforeDbFail + 1);

    // 5. Distributed recovery sweep prevents multi-worker overlap and ignores unrelated outbox types
    await adminDb.client.outboxEvent.create({
      data: {
        tenantId: tenant.id,
        eventType: 'media.inbound.requested',
        aggregateId: msgDbFail.id,
        payloadJson: { tenantId: tenant.id, messageId: msgDbFail.id },
      },
    });
    const unrelatedOutbox = await adminDb.client.outboxEvent.create({
      data: {
        tenantId: tenant.id,
        eventType: 'message.created',
        aggregateId: msgDbFail.id,
        payloadJson: { messageId: msgDbFail.id },
      },
    });

    let lockHolder: string | null = null;
    const mockRedis = {
      set: vi.fn(async (_key: string, val: string, ..._args: unknown[]) => {
        if (lockHolder !== null) return null;
        lockHolder = val;
        return 'OK';
      }),
      eval: vi.fn(async (_script: string, _numKeys: number, _key: string, val: string) => {
        if (lockHolder === val) {
          lockHolder = null;
          return 1;
        }
        return 0;
      }),
    };

    const enqueued: string[] = [];
    const sweepDispatcher = {
      enqueue: vi.fn(async (p) => {
        enqueued.push(p.messageId);
      }),
    };

    // Simulate another worker already holding the lock -> skipped cleanly
    lockHolder = 'other-worker-token';
    const skippedSweep = await runInboundMediaRecoverySweep({
      db: appDb,
      redis: mockRedis,
      dispatcher: sweepDispatcher,
      logger,
    });
    expect(skippedSweep.acquired).toBe(false);
    expect(enqueued).toHaveLength(0);

    // Release lock -> sweep recovers media.inbound.requested and leaves message.created untouched
    lockHolder = null;
    const okSweep = await runInboundMediaRecoverySweep({
      db: appDb,
      redis: mockRedis,
      dispatcher: sweepDispatcher,
      logger,
    });
    expect(okSweep.acquired).toBe(true);
    expect(okSweep.recovered).toBeGreaterThanOrEqual(1);
    expect(enqueued).toContain(msgDbFail.id);

    const unrelatedAfter = await adminDb.client.outboxEvent.findUniqueOrThrow({
      where: { id: unrelatedOutbox.id },
    });
    expect(unrelatedAfter.publishedAt).toBeNull();
  });
});
