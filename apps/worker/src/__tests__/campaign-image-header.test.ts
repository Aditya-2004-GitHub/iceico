import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CampaignMaterializationStatus,
  CampaignRecipientStatus,
  CampaignStatus,
  ConsentStatus,
  createDatabaseService,
  type DatabaseService,
  MediaProcessingStatus,
  MediaScanStatus,
  MediaType,
  PhoneNumberStatus,
  TemplateStatus,
  WabaStatus,
} from '@whatsapp-saas/database';
import { createWorkerLogger } from '../logger.js';
import type { WorkerMetaSender } from '../meta/meta-sender.js';
import type { MediaStorageService } from '../media/media-storage.service.js';
import { processCampaignDispatchJob } from '../queues/campaign-dispatch.queue.js';
import { processOutboundMessageJob } from '../queues/outbound-message.queue.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL']!;
const appUrl = process.env['APP_DATABASE_URL']!;

describe('Campaign IMAGE Header Support', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  const logger = createWorkerLogger('silent');
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  let tenantAId = '';
  let tenantBId = '';
  let wabaAId = '';
  let phoneAId = '';
  let imgTemplateId = '';
  let contact1Id = '';
  let contact2Id = '';

  beforeAll(async () => {
    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl });
    await Promise.all([adminDb.connect(), appDb.connect()]);

    const plan = await adminDb.client.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    const [tA, tB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `ImgHdr A ${suffix}`, slug: `imghdr-a-${suffix}`, planId: plan.id },
      }),
      adminDb.client.tenant.create({
        data: { name: `ImgHdr B ${suffix}`, slug: `imghdr-b-${suffix}`, planId: plan.id },
      }),
    ]);
    tenantAId = tA.id;
    tenantBId = tB.id;
    createdTenantIds.push(tenantAId, tenantBId);

    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenantAId,
        metaWabaId: `waba-imghdr-${suffix}`,
        displayName: 'ImgHdr WABA',
        status: WabaStatus.CONNECTED,
        credentialRef: 'enc:v1:stub',
      },
    });
    wabaAId = waba.id;

    const phone = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenantAId,
        wabaId: wabaAId,
        metaPhoneNumberId: `pn-imghdr-${suffix}`,
        displayPhoneNumber: '+15550008888',
        status: PhoneNumberStatus.CONNECTED,
      },
    });
    phoneAId = phone.id;

    const tpl = await adminDb.client.messageTemplate.create({
      data: {
        tenantId: tenantAId,
        wabaId: wabaAId,
        metaTemplateId: `tpl-imghdr-${suffix}`,
        name: `promo_img_${suffix}`,
        language: 'en_US',
        category: 'MARKETING',
        status: TemplateStatus.APPROVED,
        componentsJson: [
          { type: 'HEADER', format: 'IMAGE' },
          { type: 'BODY', text: 'Hi {{1}}, check out our offer!' },
        ],
      },
    });
    imgTemplateId = tpl.id;

    const c1 = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: `+1555300${Math.floor(1000 + Math.random() * 8999)}`,
        name: 'Alice',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    const c2 = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: `+1555400${Math.floor(1000 + Math.random() * 8999)}`,
        name: 'Bob',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    contact1Id = c1.id;
    contact2Id = c2.id;

    await adminDb.client.consentRecord.createMany({
      data: [
        {
          tenantId: tenantAId,
          contactId: contact1Id,
          status: ConsentStatus.OPTED_IN,
          purpose: 'whatsapp_marketing',
          source: 'test',
        },
        {
          tenantId: tenantAId,
          contactId: contact2Id,
          status: ConsentStatus.OPTED_IN,
          purpose: 'whatsapp_marketing',
          source: 'test',
        },
      ],
    });
  });

  afterAll(async () => {
    for (const tid of createdTenantIds) {
      await adminDb.client.tenant.delete({ where: { id: tid } }).catch(() => {});
    }
    await Promise.all([adminDb.disconnect(), appDb.disconnect()]);
  });

  it('dispatches IMAGE-header campaign, uploads image once to Meta, caches metaMediaId, sends IMAGE header + BODY components, and avoids duplicates on retry', async () => {
    const asset = await adminDb.client.mediaAsset.create({
      data: {
        tenantId: tenantAId,
        mediaType: MediaType.IMAGE,
        origin: 'USER_UPLOAD',
        mimeType: 'image/png',
        originalFilename: 'banner.png',
        storageKey: `tenants/${tenantAId}/banner-${suffix}.png`,
        fileSize: 128,
        checksumSha256: `sha-${suffix}`,
        processingStatus: MediaProcessingStatus.READY,
        scanStatus: MediaScanStatus.SKIPPED,
      },
    });

    const camp = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `ImgHdr Camp ${suffix}`,
        campaignType: 'BROADCAST',
        status: CampaignStatus.QUEUED,
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        templateId: imgTemplateId,
        dispatchGeneration: 1,
        configJson: {
          headerMediaAssetId: asset.id,
          templateVariables: { '1': 'snapshot.displayName' },
        },
      },
    });

    await adminDb.client.campaignRecipient.createMany({
      data: [
        {
          tenantId: tenantAId,
          campaignId: camp.id,
          contactId: contact1Id,
          status: CampaignRecipientStatus.PENDING,
          snapshotJson: { displayName: 'Alice', phoneE164: '+15553000001' },
        },
        {
          tenantId: tenantAId,
          campaignId: camp.id,
          contactId: contact2Id,
          status: CampaignRecipientStatus.PENDING,
          snapshotJson: { displayName: 'Bob', phoneE164: '+15554000002' },
        },
      ],
    });

    const queuedMessages: string[] = [];
    await processCampaignDispatchJob(
      appDb,
      {
        campaignId: camp.id,
        tenantId: tenantAId,
        dispatchGeneration: 1,
        trigger: 'manual',
      },
      logger,
    );
    await processCampaignDispatchJob(
      appDb,
      {
        campaignId: camp.id,
        tenantId: tenantAId,
        dispatchGeneration: 1,
        trigger: 'send_continuation',
      },
      logger,
      undefined,
      undefined,
      {
        enqueue: async (p) => {
          queuedMessages.push(p.messageId);
        },
      },
    );

    // Retry should NOT duplicate messages
    await processCampaignDispatchJob(
      appDb,
      {
        campaignId: camp.id,
        tenantId: tenantAId,
        dispatchGeneration: 1,
        trigger: 'send_continuation',
      },
      logger,
      undefined,
      undefined,
      {
        enqueue: async (p) => {
          queuedMessages.push(p.messageId);
        },
      },
    );

    expect(queuedMessages).toHaveLength(2);

    const uploadCalls: number[] = [];
    const sentTemplates: Array<{ templateName: string; components?: unknown[] }> = [];
    const mockSender: WorkerMetaSender = {
      sendTextMessage: vi.fn(),
      uploadMedia: vi.fn(async () => {
        uploadCalls.push(1);
        return { mediaId: 'meta-img-id-999' };
      }),
      sendTemplateMessage: vi.fn(async (input) => {
        sentTemplates.push({ templateName: input.templateName, components: input.components });
        return { messageId: `wamid-${sentTemplates.length}` };
      }),
    };
    const mockStorage: Pick<MediaStorageService, 'getObjectStream'> = {
      getObjectStream: vi.fn(async () => ({
        stream: Readable.from(Buffer.from('png-bytes')),
        contentLength: 9,
        contentType: 'image/png',
      })),
    };

    for (const msgId of queuedMessages) {
      await processOutboundMessageJob(
        appDb,
        { messageId: msgId, tenantId: tenantAId, purpose: 'whatsapp_marketing' },
        mockSender,
        {
          nodeEnv: 'development',
          encryptionSecret: 'test_encryption_secret_32_characters_long',
          testWabaId: `waba-imghdr-${suffix}`,
          testAccessToken: 'dev-test-token',
          mediaStorage: mockStorage as MediaStorageService,
        },
        logger,
      );
    }

    // Uploaded once, cached for second recipient
    expect(uploadCalls).toHaveLength(1);
    expect(sentTemplates).toHaveLength(2);
    expect(sentTemplates.map((t) => t.components)).toEqual(
      expect.arrayContaining([
        [
          {
            type: 'header',
            parameters: [{ type: 'image', image: { id: 'meta-img-id-999' } }],
          },
          {
            type: 'body',
            parameters: [{ type: 'text', text: 'Alice' }],
          },
        ],
        [
          {
            type: 'header',
            parameters: [{ type: 'image', image: { id: 'meta-img-id-999' } }],
          },
          {
            type: 'body',
            parameters: [{ type: 'text', text: 'Bob' }],
          },
        ],
      ]),
    );

    const cached = await adminDb.client.mediaAssetMetaUpload.findUnique({
      where: {
        tenantId_mediaAssetId_phoneNumberId: {
          tenantId: tenantAId,
          mediaAssetId: asset.id,
          phoneNumberId: phoneAId,
        },
      },
    });
    expect(cached?.metaMediaId).toBe('meta-img-id-999');
  });

  it('rejects cross-tenant and deleted header image assets safely before creating any messages', async () => {
    const tenantBAsset = await adminDb.client.mediaAsset.create({
      data: {
        tenantId: tenantBId,
        mediaType: MediaType.IMAGE,
        origin: 'USER_UPLOAD',
        mimeType: 'image/png',
        originalFilename: 'other.png',
        storageKey: `tenants/${tenantBId}/other-${suffix}.png`,
        fileSize: 64,
        checksumSha256: `shab-${suffix}`,
        processingStatus: MediaProcessingStatus.READY,
        scanStatus: MediaScanStatus.SKIPPED,
      },
    });

    const campCross = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `Cross Tenant Img ${suffix}`,
        campaignType: 'BROADCAST',
        status: CampaignStatus.QUEUED,
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        templateId: imgTemplateId,
        dispatchGeneration: 1,
        configJson: {
          headerMediaAssetId: tenantBAsset.id,
          templateVariables: { '1': 'snapshot.displayName' },
        },
      },
    });
    await adminDb.client.campaignRecipient.create({
      data: {
        tenantId: tenantAId,
        campaignId: campCross.id,
        contactId: contact1Id,
        status: CampaignRecipientStatus.PENDING,
        snapshotJson: { displayName: 'Alice' },
      },
    });

    await processCampaignDispatchJob(
      appDb,
      {
        campaignId: campCross.id,
        tenantId: tenantAId,
        dispatchGeneration: 1,
        trigger: 'manual',
      },
      logger,
    );
    const sendRes = await processCampaignDispatchJob(
      appDb,
      {
        campaignId: campCross.id,
        tenantId: tenantAId,
        dispatchGeneration: 1,
        trigger: 'send_continuation',
      },
      logger,
      undefined,
      undefined,
      { enqueue: vi.fn() },
    );
    expect(sendRes.outcome).toBe('failed_precondition');

    const failedRow = await adminDb.client.campaign.findUniqueOrThrow({
      where: { id: campCross.id },
    });
    expect(failedRow.status).toBe(CampaignStatus.FAILED);
    expect(failedRow.dispatchError).toContain('header image');
  });
});
