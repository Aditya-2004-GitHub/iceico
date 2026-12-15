import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import dotenv from 'dotenv';
import { UnrecoverableError } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ConsentStatus,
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
  WabaStatus,
} from '@whatsapp-saas/database';
import type { MediaStorageService } from '@whatsapp-saas/shared-utils';
import { createWorkerLogger } from '../logger.js';
import {
  createWorkerMetaSender,
  WorkerMetaSendError,
  type WorkerMetaSender,
} from '../meta/meta-sender.js';
import { processOutboundMessageJob } from '../queues/outbound-message.queue.js';
import { processMetaWebhookJob } from '../queues/meta-webhook.queue.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

function createMockMediaStorage(bytes: Buffer): {
  storage: MediaStorageService;
  getStreamCalls: () => number;
} {
  let calls = 0;
  const storage: MediaStorageService = {
    async putObject(input) {
      return { key: input.key, eTag: '"etag"' };
    },
    async getObjectStream() {
      calls += 1;
      return {
        stream: Readable.from([bytes.subarray(0, 8), bytes.subarray(8)]),
        contentType: 'application/pdf',
        contentLength: bytes.length,
        acceptRanges: 'bytes',
      };
    },
    async deleteObject() {},
    async headObject() {
      return { contentType: 'application/pdf', contentLength: bytes.length };
    },
  };
  return { storage, getStreamCalls: () => calls };
}

describe('Phase 4: Outbound Direct Media Worker & Meta Sender', () => {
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
      await adminDb.client.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
    }
    await Promise.all([appDb.disconnect(), adminDb.disconnect()]);
  });

  it('createWorkerMetaSender streams multipart uploadMedia and builds IMAGE/DOCUMENT/VIDEO payloads', async () => {
    const capturedRequests: Array<{
      url: string;
      headers: Record<string, string>;
      bodyBytes: Buffer;
    }> = [];

    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      let bodyBytes = Buffer.alloc(0);
      if (typeof init?.body === 'string') {
        bodyBytes = Buffer.from(init.body, 'utf8');
      } else if (init?.body && typeof (init.body as ReadableStream).getReader === 'function') {
        const reader = (init.body as ReadableStream<Uint8Array>).getReader();
        const chunks: Buffer[] = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) chunks.push(Buffer.from(value));
        }
        bodyBytes = Buffer.concat(chunks);
      }
      capturedRequests.push({ url, headers, bodyBytes });

      if (url.endsWith('/media')) {
        return new Response(JSON.stringify({ id: 'meta_media_123' }), { status: 200 });
      }
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.media.1' }] }), {
        status: 200,
      });
    };

    const sender = createWorkerMetaSender('v27.0', fetchMock);
    const pdfSample = Buffer.from('%PDF-1.4\nhello world\n%%EOF\n', 'utf8');
    const uploadRes = await sender.uploadMedia!({
      phoneNumberId: '1569742542889798',
      accessToken: 'secret-token-never-logged',
      body: Readable.from([pdfSample.subarray(0, 10), pdfSample.subarray(10)]),
      mimeType: 'application/pdf',
      filename: 'invoice"bad\r\n.pdf',
      contentLength: pdfSample.length,
    });
    expect(uploadRes.mediaId).toBe('meta_media_123');
    expect(capturedRequests[0]!.url).toBe(
      'https://graph.facebook.com/v27.0/1569742542889798/media',
    );
    expect(capturedRequests[0]!.headers['Content-Type']).toMatch(
      /^multipart\/form-data; boundary=/,
    );
    expect(Number(capturedRequests[0]!.headers['Content-Length'])).toBe(
      capturedRequests[0]!.bodyBytes.length,
    );
    const multipartText = capturedRequests[0]!.bodyBytes.toString('utf8');
    expect(multipartText).toContain('name="messaging_product"\r\n\r\nwhatsapp');
    expect(multipartText).toContain('name="type"\r\n\r\napplication/pdf');
    expect(multipartText).toContain('filename="invoice_bad__.pdf"');
    expect(multipartText).toContain('%PDF-1.4\nhello world\n%%EOF\n');

    await sender.sendMediaMessage!({
      phoneNumberId: '1569742542889798',
      accessToken: 'secret-token-never-logged',
      to: '919876543210',
      mediaType: 'DOCUMENT',
      metaMediaId: 'meta_media_123',
      caption: 'Your invoice',
      filename: 'invoice.pdf',
      bizOpaqueCallbackData: 'msg-doc-1',
    });

    const sentDoc = JSON.parse(capturedRequests[1]!.bodyBytes.toString('utf8'));
    expect(sentDoc).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '919876543210',
      type: 'document',
      document: {
        id: 'meta_media_123',
        caption: 'Your invoice',
        filename: 'invoice.pdf',
      },
      biz_opaque_callback_data: 'msg-doc-1',
    });

    await sender.sendMediaMessage!({
      phoneNumberId: '1569742542889798',
      accessToken: 'secret-token-never-logged',
      to: '919876543210',
      mediaType: 'IMAGE',
      metaMediaId: 'meta_img_1',
      caption: 'Photo caption',
    });
    const sentImg = JSON.parse(capturedRequests[2]!.bodyBytes.toString('utf8'));
    expect(sentImg.type).toBe('image');
    expect(sentImg.image).toEqual({ id: 'meta_img_1', caption: 'Photo caption' });

    await sender.sendMediaMessage!({
      phoneNumberId: '1569742542889798',
      accessToken: 'secret-token-never-logged',
      to: '919876543210',
      mediaType: 'VIDEO',
      metaMediaId: 'meta_vid_1',
    });
    const sentVid = JSON.parse(capturedRequests[3]!.bodyBytes.toString('utf8'));
    expect(sentVid.type).toBe('video');
    expect(sentVid.video).toEqual({ id: 'meta_vid_1' });
  });

  it('classifies uploadMedia timeouts as TRANSIENT and destroys source stream on error', async () => {
    const sourceStream = new Readable({
      read() {
        this.push(Buffer.from('chunk'));
      },
    });
    const destroySpy = vi.spyOn(sourceStream, 'destroy');

    const timeoutFetch: typeof fetch = async () => {
      const err = new Error('Timed out');
      err.name = 'TimeoutError';
      throw err;
    };

    const sender = createWorkerMetaSender('v27.0', timeoutFetch);
    await expect(
      sender.uploadMedia!({
        phoneNumberId: '1569742542889798',
        accessToken: 'tok',
        body: sourceStream,
        mimeType: 'image/jpeg',
        filename: 'pic.jpg',
      }),
    ).rejects.toMatchObject({
      code: 'META_MEDIA_UPLOAD_TIMEOUT',
      category: 'TRANSIENT',
    });
    expect(destroySpy).toHaveBeenCalled();
  });

  it('guarantees stream cleanup in finally on success, network error, early 4xx/5xx, already-destroyed streams, and cleanup errors', async () => {
    const makeStream = () =>
      new Readable({
        read() {
          this.push(Buffer.from('chunk-data'));
          this.push(null);
        },
      });

    // 1. Successful upload cleans up un-destroyed stream
    const successStream = makeStream();
    const successFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ id: 'meta_ok_1' }), { status: 200 });
    const okSender = createWorkerMetaSender('v27.0', successFetch);
    const okRes = await okSender.uploadMedia!({
      phoneNumberId: '1569742542889798',
      accessToken: 'tok',
      body: successStream,
      mimeType: 'image/jpeg',
      filename: 'ok.jpg',
    });
    expect(okRes.mediaId).toBe('meta_ok_1');
    expect(successStream.destroyed).toBe(true);

    // 2. Network failure cleans up stream
    const netStream = makeStream();
    const netFetch: typeof fetch = async () => {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    };
    const netSender = createWorkerMetaSender('v27.0', netFetch);
    await expect(
      netSender.uploadMedia!({
        phoneNumberId: '1569742542889798',
        accessToken: 'tok',
        body: netStream,
        mimeType: 'image/jpeg',
        filename: 'net.jpg',
      }),
    ).rejects.toMatchObject({
      code: 'META_MEDIA_UPLOAD_NETWORK',
      category: 'TRANSIENT',
    });
    expect(netStream.destroyed).toBe(true);

    // 3. Early Meta HTTP 4xx response cleans up stream without consuming body
    const early4xxStream = makeStream();
    const early4xxFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Invalid media', code: 100 } }), {
        status: 400,
      });
    const early4xxSender = createWorkerMetaSender('v27.0', early4xxFetch);
    await expect(
      early4xxSender.uploadMedia!({
        phoneNumberId: '1569742542889798',
        accessToken: 'tok',
        body: early4xxStream,
        mimeType: 'image/jpeg',
        filename: 'bad.jpg',
      }),
    ).rejects.toMatchObject({
      code: 'META_API_PERMANENT',
      category: 'PERMANENT',
      providerCode: '100',
    });
    expect(early4xxStream.destroyed).toBe(true);

    // 4. Early Meta HTTP 5xx response cleans up stream without consuming body
    const early5xxStream = makeStream();
    const early5xxFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Upstream unavailable', code: 2 } }), {
        status: 503,
      });
    const early5xxSender = createWorkerMetaSender('v27.0', early5xxFetch);
    await expect(
      early5xxSender.uploadMedia!({
        phoneNumberId: '1569742542889798',
        accessToken: 'tok',
        body: early5xxStream,
        mimeType: 'image/jpeg',
        filename: 'err5xx.jpg',
      }),
    ).rejects.toMatchObject({
      code: 'META_API_TRANSIENT',
      category: 'TRANSIENT',
      providerCode: '2',
    });
    expect(early5xxStream.destroyed).toBe(true);

    // 5. Already-destroyed stream does not cause errors
    const destroyedStream = makeStream();
    destroyedStream.destroy();
    const destroySpyAlready = vi.spyOn(destroyedStream, 'destroy');
    const alreadyRes = await okSender.uploadMedia!({
      phoneNumberId: '1569742542889798',
      accessToken: 'tok',
      body: destroyedStream,
      mimeType: 'image/jpeg',
      filename: 'already.jpg',
    });
    expect(alreadyRes.mediaId).toBe('meta_ok_1');
    expect(destroySpyAlready).not.toHaveBeenCalled();

    // 6. Cleanup error does not mask the original upload error
    const throwOnDestroyStream = makeStream();
    vi.spyOn(throwOnDestroyStream, 'destroy').mockImplementation(() => {
      throw new Error('Cleanup failure should be suppressed');
    });
    await expect(
      netSender.uploadMedia!({
        phoneNumberId: '1569742542889798',
        accessToken: 'tok',
        body: throwOnDestroyStream,
        mimeType: 'image/jpeg',
        filename: 'mask.jpg',
      }),
    ).rejects.toMatchObject({
      code: 'META_MEDIA_UPLOAD_NETWORK',
      category: 'TRANSIENT',
    });
  });

  it('uploads on cache miss, reuses cached metaMediaId on second send, re-uploads when expired, and updates via webhook', async () => {
    const tenant = await adminDb.client.tenant.create({
      data: { name: `Media Worker ${suffix}`, slug: `mw-${suffix}`, status: 'ACTIVE' },
    });
    createdTenantIds.push(tenant.id);

    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenant.id,
        metaWabaId: `waba_mw_${suffix}`,
        displayName: 'Media Worker WABA',
        status: WabaStatus.CONNECTED,
      },
    });
    const phone1 = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenant.id,
        wabaId: waba.id,
        metaPhoneNumberId: `pn1_${suffix}`,
        displayPhoneNumber: '+15550001001',
        status: PhoneNumberStatus.CONNECTED,
      },
    });
    const phone2 = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenant.id,
        wabaId: waba.id,
        metaPhoneNumberId: `pn2_${suffix}`,
        displayPhoneNumber: '+15550001002',
        status: PhoneNumberStatus.CONNECTED,
      },
    });
    const contact = await adminDb.client.contact.create({
      data: {
        tenantId: tenant.id,
        phoneE164: '+919876543219',
        name: 'Media Recipient',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    const conversation = await adminDb.client.conversation.create({
      data: {
        tenantId: tenant.id,
        phoneNumberId: phone1.id,
        contactId: contact.id,
        lastMessageAt: new Date(),
      },
    });
    const asset = await adminDb.client.mediaAsset.create({
      data: {
        tenantId: tenant.id,
        origin: MediaOrigin.USER_UPLOAD,
        mediaType: MediaType.DOCUMENT,
        mimeType: 'application/pdf',
        originalFilename: 'brochure.pdf',
        storageKey: `${tenant.id}/${randomUUID()}.pdf`,
        fileSize: 28,
        checksumSha256: 'c'.repeat(64),
        processingStatus: MediaProcessingStatus.READY,
        scanStatus: MediaScanStatus.SKIPPED,
      },
    });

    const msg1 = await adminDb.client.message.create({
      data: {
        tenantId: tenant.id,
        conversationId: conversation.id,
        wabaId: waba.id,
        phoneNumberId: phone1.id,
        contactId: contact.id,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.DOCUMENT,
        status: MessageStatus.QUEUED,
        purpose: 'whatsapp_transactional',
        mediaAssetId: asset.id,
        caption: 'Brochure 1',
        payloadJson: { mediaAssetId: asset.id, caption: 'Brochure 1' },
      },
    });
    const msg2 = await adminDb.client.message.create({
      data: {
        tenantId: tenant.id,
        conversationId: conversation.id,
        wabaId: waba.id,
        phoneNumberId: phone1.id,
        contactId: contact.id,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.DOCUMENT,
        status: MessageStatus.QUEUED,
        purpose: 'whatsapp_transactional',
        mediaAssetId: asset.id,
        caption: 'Brochure 2',
        payloadJson: { mediaAssetId: asset.id, caption: 'Brochure 2' },
      },
    });
    const conv2 = await adminDb.client.conversation.create({
      data: {
        tenantId: tenant.id,
        phoneNumberId: phone2.id,
        contactId: contact.id,
        lastMessageAt: new Date(),
      },
    });
    const msgOtherPhone = await adminDb.client.message.create({
      data: {
        tenantId: tenant.id,
        conversationId: conv2.id,
        wabaId: waba.id,
        phoneNumberId: phone2.id,
        contactId: contact.id,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.DOCUMENT,
        status: MessageStatus.QUEUED,
        purpose: 'whatsapp_transactional',
        mediaAssetId: asset.id,
        caption: 'Brochure phone2',
        payloadJson: { mediaAssetId: asset.id, caption: 'Brochure phone2' },
      },
    });

    const mockStorage = createMockMediaStorage(Buffer.from('%PDF-1.4\nbrochure\n%%EOF\n', 'utf8'));
    let uploadCounter = 0;
    let sendCounter = 0;
    const sender: WorkerMetaSender = {
      sendTextMessage: vi.fn(async () => ({ messageId: 'unused' })),
      sendTemplateMessage: vi.fn(async () => ({ messageId: 'unused' })),
      uploadMedia: vi.fn(async (input) => {
        uploadCounter += 1;
        return { mediaId: `meta_cached_${input.phoneNumberId}_${uploadCounter}` };
      }),
      sendMediaMessage: vi.fn(async () => {
        sendCounter += 1;
        return { messageId: `wamid.p4.${sendCounter}` };
      }),
    };

    const workerConfig = {
      nodeEnv: 'development',
      encryptionSecret: 'phase4_worker_test_secret_32_chars_min',
      testWabaId: waba.metaWabaId,
      testAccessToken: 'dev-test-token-value',
      mediaStorage: mockStorage.storage,
    };

    // 1. First send on phone1 -> cache miss -> uploads once + caches
    const res1 = await processOutboundMessageJob(
      appDb,
      { messageId: msg1.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
      sender,
      workerConfig,
      logger,
    );
    expect(res1.outcome).toBe('sent');
    expect(sender.uploadMedia).toHaveBeenCalledTimes(1);
    expect(mockStorage.getStreamCalls()).toBe(1);

    const cachedRow = await adminDb.client.mediaAssetMetaUpload.findUnique({
      where: {
        tenantId_mediaAssetId_phoneNumberId: {
          tenantId: tenant.id,
          mediaAssetId: asset.id,
          phoneNumberId: phone1.id,
        },
      },
    });
    expect(cachedRow?.metaMediaId).toBe(`meta_cached_${phone1.metaPhoneNumberId}_1`);

    // 2. Second send on phone1 -> cache hit -> NO uploadMedia or getObjectStream
    const res2 = await processOutboundMessageJob(
      appDb,
      { messageId: msg2.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
      sender,
      workerConfig,
      logger,
    );
    expect(res2.outcome).toBe('sent');
    expect(sender.uploadMedia).toHaveBeenCalledTimes(1);
    expect(mockStorage.getStreamCalls()).toBe(1);
    expect(sender.sendMediaMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        metaMediaId: `meta_cached_${phone1.metaPhoneNumberId}_1`,
        mediaType: 'DOCUMENT',
        filename: 'brochure.pdf',
      }),
    );

    // 3. Send on phone2 -> separate phoneNumber cache miss -> uploads for phone2
    const resPhone2 = await processOutboundMessageJob(
      appDb,
      { messageId: msgOtherPhone.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
      sender,
      workerConfig,
      logger,
    );
    expect(resPhone2.outcome).toBe('sent');
    expect(sender.uploadMedia).toHaveBeenCalledTimes(2);
    expect(mockStorage.getStreamCalls()).toBe(2);

    // 4. Expired cache forces re-upload on phone1
    await adminDb.client.mediaAssetMetaUpload.update({
      where: { id: cachedRow!.id },
      data: { expiresAt: new Date(Date.now() - 10_000) },
    });
    const msg3 = await adminDb.client.message.create({
      data: {
        tenantId: tenant.id,
        conversationId: conversation.id,
        wabaId: waba.id,
        phoneNumberId: phone1.id,
        contactId: contact.id,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.DOCUMENT,
        status: MessageStatus.QUEUED,
        purpose: 'whatsapp_transactional',
        mediaAssetId: asset.id,
        payloadJson: { mediaAssetId: asset.id },
      },
    });
    await processOutboundMessageJob(
      appDb,
      { messageId: msg3.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
      sender,
      workerConfig,
      logger,
    );
    expect(sender.uploadMedia).toHaveBeenCalledTimes(3);

    // 5. Ambiguous timeout on sendMediaMessage transitions to UNKNOWN without resend
    const msgAmbiguous = await adminDb.client.message.create({
      data: {
        tenantId: tenant.id,
        conversationId: conversation.id,
        wabaId: waba.id,
        phoneNumberId: phone1.id,
        contactId: contact.id,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.DOCUMENT,
        status: MessageStatus.QUEUED,
        purpose: 'whatsapp_transactional',
        mediaAssetId: asset.id,
        payloadJson: { mediaAssetId: asset.id },
      },
    });
    const ambiguousSender: WorkerMetaSender = {
      ...sender,
      sendMediaMessage: vi.fn(async () => {
        throw new WorkerMetaSendError(
          'META_API_AMBIGUOUS_TIMEOUT',
          'Timed out after dispatch',
          'AMBIGUOUS_TIMEOUT',
        );
      }),
    };
    await expect(
      processOutboundMessageJob(
        appDb,
        { messageId: msgAmbiguous.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
        ambiguousSender,
        workerConfig,
        logger,
      ),
    ).rejects.toBeInstanceOf(UnrecoverableError);

    const unknownRow = await adminDb.client.message.findUniqueOrThrow({
      where: { id: msgAmbiguous.id },
    });
    expect(unknownRow.status).toBe(MessageStatus.UNKNOWN);

    // 6. Webhook status correlation (delivered -> read) updates media message msg1
    const tsNow = Math.floor(Date.now() / 1000);
    const whDelivered = await adminDb.client.webhookEvent.create({
      data: {
        tenant: { connect: { id: tenant.id } },
        provider: 'meta',
        eventKey: `wh-deliv-${suffix}`,
        eventType: 'status',
        payloadJson: {
          kind: 'status',
          status: { id: 'wamid.p4.1', status: 'delivered', timestamp: String(tsNow) },
        },
      },
    });
    const whRead = await adminDb.client.webhookEvent.create({
      data: {
        tenant: { connect: { id: tenant.id } },
        provider: 'meta',
        eventKey: `wh-read-${suffix}`,
        eventType: 'status',
        payloadJson: {
          kind: 'status',
          status: { id: 'wamid.p4.1', status: 'read', timestamp: String(tsNow + 1) },
        },
      },
    });
    await processMetaWebhookJob(
      appDb,
      {
        webhookEventId: whDelivered.id,
        tenantId: tenant.id,
        provider: 'meta',
        eventType: 'status',
      },
      logger,
    );
    await processMetaWebhookJob(
      appDb,
      { webhookEventId: whRead.id, tenantId: tenant.id, provider: 'meta', eventType: 'status' },
      logger,
    );

    const updatedMsg1 = await adminDb.client.message.findUniqueOrThrow({
      where: { id: msg1.id },
    });
    expect(updatedMsg1.status).toBe(MessageStatus.READ);
    expect(updatedMsg1.deliveredAt).not.toBeNull();
    expect(updatedMsg1.readAt).not.toBeNull();
  });
});
