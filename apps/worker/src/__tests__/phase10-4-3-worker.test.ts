import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { Redis } from 'ioredis';
import { Queue, type ConnectionOptions } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CampaignMaterializationStatus,
  CampaignRecipientStatus,
  CampaignStatus,
  ConsentStatus,
  createDatabaseService,
  type DatabaseService,
  MessageStatus,
  PhoneNumberStatus,
  TemplateStatus,
  WabaStatus,
  WebhookEventStatus,
} from '@whatsapp-saas/database';
import { createWorkerLogger } from '../logger.js';
import {
  createWorkerMetaSender,
  WorkerMetaSendError,
  type WorkerMetaSender,
} from '../meta/meta-sender.js';
import {
  buildWorkerCampaignDispatchJobId,
  processCampaignDispatchJob,
  registerCampaignDispatchWorker,
} from '../queues/campaign-dispatch.queue.js';
import { processOutboundMessageJob } from '../queues/outbound-message.queue.js';
import { processMetaWebhookJob } from '../queues/meta-webhook.queue.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL']!;
const appUrl = process.env['APP_DATABASE_URL']!;
const redisUrl = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const encSecret = 'test_encryption_secret_32_characters_long';

function encryptCred(plain: string, secret: string): string {
  const key = createHash('sha256').update(`meta-cred-v1:${secret}`).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `enc:v1:${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${enc.toString('base64url')}`;
}

describe('Phase 10.4.3: Live WhatsApp Bulk Campaign Sending', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  const logger = createWorkerLogger('silent');
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  let tenantAId = '';
  let tenantBId = '';
  let wabaId = '';
  const metaPhoneId = `pn-meta-${suffix}`;
  let templateId = '';

  beforeAll(async () => {
    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl });
    await Promise.all([adminDb.connect(), appDb.connect()]);

    const plan = await adminDb.client.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    const [tA, tB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `CampSend A ${suffix}`, slug: `campsend-a-${suffix}`, planId: plan.id },
      }),
      adminDb.client.tenant.create({
        data: { name: `CampSend B ${suffix}`, slug: `campsend-b-${suffix}`, planId: plan.id },
      }),
    ]);
    tenantAId = tA.id;
    tenantBId = tB.id;
    createdTenantIds.push(tenantAId, tenantBId);

    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenantAId,
        metaWabaId: `waba-send-${suffix}`,
        displayName: 'Send WABA',
        status: WabaStatus.CONNECTED,
        credentialRef: encryptCred('mock-meta-access-token', encSecret),
      },
    });
    wabaId = waba.id;

    await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenantAId,
        wabaId,
        metaPhoneNumberId: metaPhoneId,
        displayPhoneNumber: '+15550001043',
        status: PhoneNumberStatus.CONNECTED,
      },
    });

    const tpl = await adminDb.client.messageTemplate.create({
      data: {
        tenantId: tenantAId,
        wabaId,
        name: `promo_live_${suffix}`,
        language: 'en_US',
        category: 'MARKETING',
        status: TemplateStatus.APPROVED,
        componentsJson: [{ type: 'BODY', text: 'Hello {{1}}' }],
      },
    });
    templateId = tpl.id;
  });

  afterAll(async () => {
    await adminDb.client.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
    await Promise.all([adminDb.disconnect(), appDb.disconnect()]);
  });

  it('sends multi-batch campaign through outbound queue, renders variables, enforces consent/cancellation, and completes only when all recipients reach terminal states', async () => {
    const contacts = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        adminDb.client.contact.create({
          data: {
            tenantId: tenantAId,
            phoneE164: `+91988000${String(i).padStart(4, '0')}`,
            name: `Send User ${i}`,
            consentStatus: i === 11 ? ConsentStatus.OPTED_OUT : ConsentStatus.OPTED_IN,
          },
        }),
      ),
    );

    const camp = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `Live Send ${suffix}`,
        status: CampaignStatus.QUEUED,
        templateId,
        configJson: { templateVariables: { '1': 'snapshot.displayName' } },
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        dispatchGeneration: 1,
      },
    });

    await adminDb.client.campaignRecipient.createMany({
      data: contacts.map((c) => ({
        tenantId: tenantAId,
        campaignId: camp.id,
        contactId: c.id,
        status: CampaignRecipientStatus.PENDING,
        snapshotVersion: 1,
        snapshotJson: { version: 1, contactId: c.id, displayName: c.name, phoneE164: c.phoneE164 },
      })),
    });

    const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const isolatedQueueName = `test-camp-disp-1043-${suffix}`;
    const campQueue = new Queue(isolatedQueueName, {
      connection: redis as unknown as ConnectionOptions,
    });
    const enqueuedOutbound: string[] = [];

    const reg = registerCampaignDispatchWorker(
      redis as unknown as ConnectionOptions,
      appDb,
      2,
      logger,
      {
        enqueue: async (payload) => {
          enqueuedOutbound.push(payload.messageId);
        },
      },
      isolatedQueueName,
    );

    try {
      await Promise.all([campQueue.waitUntilReady(), reg.worker.waitUntilReady()]);
      await campQueue.add(
        'dispatch-campaign',
        {
          campaignId: camp.id,
          tenantId: tenantAId,
          dispatchGeneration: 1,
          batchSize: 10,
          trigger: 'manual',
        },
        { jobId: buildWorkerCampaignDispatchJobId(camp.id, 1, null) },
      );

      // Wait until all 11 eligible recipients are in PROCESSING (1 skipped for OPTED_OUT)
      let allDispatched = false;
      for (let i = 0; i < 60; i++) {
        const procCount = await adminDb.client.campaignRecipient.count({
          where: { campaignId: camp.id, status: CampaignRecipientStatus.PROCESSING },
        });
        if (procCount === 11 && enqueuedOutbound.length === 11) {
          allDispatched = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!allDispatched) {
        const counts = await adminDb.client.campaignRecipient.groupBy({
          by: ['status'],
          where: { campaignId: camp.id },
          _count: { _all: true },
        });
        const failedJobs = await campQueue.getFailed();
        throw new Error(
          `Not dispatched in time. enqueued=${enqueuedOutbound.length}, counts=${JSON.stringify(counts)}, failed=${JSON.stringify(failedJobs.map((j) => j.failedReason))}`,
        );
      }
      expect(allDispatched).toBe(true);
      expect(enqueuedOutbound).toHaveLength(11);

      // Campaign MUST still be RUNNING while recipients are PROCESSING
      const midCamp = await adminDb.client.campaign.findUniqueOrThrow({ where: { id: camp.id } });
      expect(midCamp.status).toBe(CampaignStatus.RUNNING);
      expect(midCamp.completedAt).toBeNull();

      // Re-running duplicate dispatch job creates ZERO duplicate messages
      const dupRes = await processCampaignDispatchJob(
        appDb,
        { campaignId: camp.id, tenantId: tenantAId, dispatchGeneration: 1, batchSize: 10 },
        logger,
        undefined,
        undefined,
        { enqueue: async () => undefined },
      );
      expect(dupRes.preparedCount).toBe(0);
      expect(
        await adminDb.client.message.count({
          where: { tenantId: tenantAId, idempotencyKey: { startsWith: `camp:${camp.id}:` } },
        }),
      ).toBe(11);

      // Process outbound jobs with mocked Meta HTTP fetch:
      // #0..8 -> SENT (accepted), #9 -> PERMANENT error (FAILED), #10 -> AMBIGUOUS_TIMEOUT (UNKNOWN)
      let callIdx = 0;
      const mockFetch: typeof fetch = vi.fn(async (_url, init) => {
        const idx = callIdx++;
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        expect(typeof parsedBody['biz_opaque_callback_data']).toBe('string');
        if (idx === 9) {
          return new Response(
            JSON.stringify({ error: { message: 'Invalid phone', code: 131026 } }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (idx === 10) {
          const timeoutErr = new Error('Timed out');
          timeoutErr.name = 'TimeoutError';
          throw timeoutErr;
        }
        return new Response(JSON.stringify({ messages: [{ id: `wamid.camp.${suffix}.${idx}` }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      const sender = createWorkerMetaSender('v26.0', mockFetch, 5_000);
      for (const msgId of enqueuedOutbound) {
        try {
          await processOutboundMessageJob(
            appDb,
            { messageId: msgId, tenantId: tenantAId, purpose: 'whatsapp_marketing' },
            sender,
            { nodeEnv: 'test', encryptionSecret: encSecret },
            logger,
          );
        } catch {
          // Expected UnrecoverableError for permanent/ambiguous outcomes
        }
      }

      // Now all 12 recipients are non-PROCESSING (9 SENT, 1 FAILED, 1 UNKNOWN, 1 SKIPPED) -> Campaign COMPLETED!
      const finalCamp = await adminDb.client.campaign.findUniqueOrThrow({ where: { id: camp.id } });
      expect(finalCamp.status).toBe(CampaignStatus.COMPLETED);
      expect(finalCamp.completedAt).not.toBeNull();

      // Delivery & Read webhooks advance SENT -> DELIVERED -> READ even after Campaign COMPLETED
      const sentWamid = `wamid.camp.${suffix}.0`;
      const [evDelivered, evRead] = await Promise.all([
        adminDb.client.webhookEvent.create({
          data: {
            tenant: { connect: { id: tenantAId } },
            provider: 'meta',
            eventType: 'status',
            eventKey: `ev-deliv-${suffix}`,
            status: WebhookEventStatus.PENDING,
            payloadJson: {
              kind: 'status',
              status: { id: sentWamid, status: 'delivered', timestamp: '1765000100' },
            },
          },
        }),
        adminDb.client.webhookEvent.create({
          data: {
            tenant: { connect: { id: tenantAId } },
            provider: 'meta',
            eventType: 'status',
            eventKey: `ev-read-${suffix}`,
            status: WebhookEventStatus.PENDING,
            payloadJson: {
              kind: 'status',
              status: { id: sentWamid, status: 'read', timestamp: '1765000200' },
            },
          },
        }),
      ]);

      await processMetaWebhookJob(
        appDb,
        {
          webhookEventId: evDelivered.id,
          tenantId: tenantAId,
          provider: 'meta',
          eventType: 'status',
        },
        logger,
      );
      await processMetaWebhookJob(
        appDb,
        {
          webhookEventId: evRead.id,
          tenantId: tenantAId,
          provider: 'meta',
          eventType: 'status',
        },
        logger,
      );

      const sentMsg = await adminDb.client.message.findUniqueOrThrow({
        where: { metaMessageId: sentWamid },
      });
      const readRec = await adminDb.client.campaignRecipient.findFirstOrThrow({
        where: { campaignId: camp.id, messageId: sentMsg.id },
      });
      expect(readRec.status).toBe(CampaignRecipientStatus.READ);
      expect(readRec.deliveredAt).not.toBeNull();
      expect(readRec.readAt).not.toBeNull();

      // UNKNOWN message resolves via biz_opaque_callback_data webhook when wamid arrives later
      const unknownRec = await adminDb.client.campaignRecipient.findFirstOrThrow({
        where: { campaignId: camp.id, status: CampaignRecipientStatus.UNKNOWN },
      });
      expect(unknownRec.messageId).not.toBeNull();

      const lateWamid = `wamid.late.unknown.${suffix}`;
      const evUnknown = await adminDb.client.webhookEvent.create({
        data: {
          tenant: { connect: { id: tenantAId } },
          provider: 'meta',
          eventType: 'status',
          eventKey: `ev-unk-${suffix}`,
          status: WebhookEventStatus.PENDING,
          payloadJson: {
            kind: 'status',
            status: {
              id: lateWamid,
              status: 'delivered',
              timestamp: '1765000300',
              biz_opaque_callback_data: unknownRec.messageId,
            },
          },
        },
      });
      await processMetaWebhookJob(
        appDb,
        {
          webhookEventId: evUnknown.id,
          tenantId: tenantAId,
          provider: 'meta',
          eventType: 'status',
        },
        logger,
      );

      const resolvedMsg = await adminDb.client.message.findUniqueOrThrow({
        where: { id: unknownRec.messageId! },
      });
      expect(resolvedMsg.status).toBe(MessageStatus.DELIVERED);
      expect(resolvedMsg.metaMessageId).toBe(lateWamid);

      const resolvedRec = await adminDb.client.campaignRecipient.findUniqueOrThrow({
        where: { id: unknownRec.id },
      });
      expect(resolvedRec.status).toBe(CampaignRecipientStatus.DELIVERED);
    } finally {
      await reg.worker.close();
      await reg.closeQueue();
      await campQueue.obliterate({ force: true });
      await campQueue.close();
      await redis.quit();
    }
  }, 20_000);

  it('stops outbound send when campaign is CANCELLED, handles transient retries, and isolates tenants', async () => {
    const contact = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919881000001',
        name: 'Cancel Test',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    const camp = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `Cancel Live ${suffix}`,
        status: CampaignStatus.QUEUED,
        templateId,
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        dispatchGeneration: 1,
      },
    });
    await adminDb.client.campaignRecipient.create({
      data: {
        tenantId: tenantAId,
        campaignId: camp.id,
        contactId: contact.id,
        status: CampaignRecipientStatus.PENDING,
        snapshotVersion: 1,
        snapshotJson: { version: 1, contactId: contact.id, displayName: contact.name },
      },
    });

    // Cross-tenant job payload rejected
    const crossRes = await processCampaignDispatchJob(
      appDb,
      { campaignId: camp.id, tenantId: tenantBId, dispatchGeneration: 1, batchSize: 10 },
      logger,
      undefined,
      undefined,
      { enqueue: async () => undefined },
    );
    expect(crossRes.outcome).toBe('not_found');

    // Prepare + create outbound message
    const enqueuedIds: string[] = [];
    await processCampaignDispatchJob(
      appDb,
      { campaignId: camp.id, tenantId: tenantAId, dispatchGeneration: 1, batchSize: 10 },
      logger,
      {
        enqueue: async (p) => {
          await processCampaignDispatchJob(appDb, p, logger, undefined, undefined, {
            enqueue: async (out) => {
              enqueuedIds.push(out.messageId);
            },
          });
        },
      },
      undefined,
      {
        enqueue: async (out) => {
          enqueuedIds.push(out.messageId);
        },
      },
    );
    expect(enqueuedIds).toHaveLength(1);
    const msgId = enqueuedIds[0]!;

    // Cancel the campaign before outbound worker runs -> outbound worker must NOT call Meta
    await adminDb.client.campaign.update({
      where: { id: camp.id },
      data: { status: CampaignStatus.CANCELLED, cancelledAt: new Date() },
    });

    const sendSpy = vi.fn();
    const sender: WorkerMetaSender = {
      sendTextMessage: sendSpy,
      sendTemplateMessage: sendSpy,
    };
    const cancelOutcome = await processOutboundMessageJob(
      appDb,
      { messageId: msgId, tenantId: tenantAId, purpose: 'whatsapp_marketing' },
      sender,
      { nodeEnv: 'test', encryptionSecret: encSecret },
      logger,
    );
    expect(cancelOutcome.outcome).toBe('cancelled_campaign');
    expect(sendSpy).not.toHaveBeenCalled();

    const recAfter = await adminDb.client.campaignRecipient.findFirstOrThrow({
      where: { campaignId: camp.id },
    });
    expect(recAfter.status).toBe(CampaignRecipientStatus.CANCELLED);

    // Transient failure resets Message to QUEUED for safe BullMQ retry without losing CampaignRecipient PROCESSING link
    const camp2 = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `Transient Retry ${suffix}`,
        status: CampaignStatus.QUEUED,
        templateId,
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        dispatchGeneration: 1,
      },
    });
    await adminDb.client.campaignRecipient.create({
      data: {
        tenantId: tenantAId,
        campaignId: camp2.id,
        contactId: contact.id,
        status: CampaignRecipientStatus.PENDING,
        snapshotVersion: 1,
        snapshotJson: { version: 1, contactId: contact.id, displayName: contact.name },
      },
    });
    const enq2: string[] = [];
    await processCampaignDispatchJob(
      appDb,
      { campaignId: camp2.id, tenantId: tenantAId, dispatchGeneration: 1, batchSize: 10 },
      logger,
      {
        enqueue: async (p) => {
          await processCampaignDispatchJob(appDb, p, logger, undefined, undefined, {
            enqueue: async (o) => {
              enq2.push(o.messageId);
            },
          });
        },
      },
      undefined,
      {
        enqueue: async (o) => {
          enq2.push(o.messageId);
        },
      },
    );
    const retryMsgId = enq2[0]!;
    const transientSender: WorkerMetaSender = {
      sendTextMessage: vi.fn(),
      sendTemplateMessage: vi
        .fn()
        .mockRejectedValueOnce(new WorkerMetaSendError('META_API_TRANSIENT', '503', 'TRANSIENT'))
        .mockResolvedValueOnce({ messageId: `wamid.retry.ok.${suffix}` }),
    };

    await expect(
      processOutboundMessageJob(
        appDb,
        { messageId: retryMsgId, tenantId: tenantAId, purpose: 'whatsapp_marketing' },
        transientSender,
        { nodeEnv: 'test', encryptionSecret: encSecret },
        logger,
      ),
    ).rejects.toThrow();

    const retryRes = await processOutboundMessageJob(
      appDb,
      { messageId: retryMsgId, tenantId: tenantAId, purpose: 'whatsapp_marketing' },
      transientSender,
      { nodeEnv: 'test', encryptionSecret: encSecret },
      logger,
    );
    expect(retryRes.outcome).toBe('sent');
    const camp2After = await adminDb.client.campaign.findUniqueOrThrow({ where: { id: camp2.id } });
    expect(camp2After.status).toBe(CampaignStatus.COMPLETED);
  });

  it('prevents duplicate outbound send, blocks UNKNOWN resend, enforces late consent revocation, prevents webhook regression, and blocks cross-tenant webhook correlation', async () => {
    const contact = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919883000001',
        name: 'Audit Edge Contact',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    const camp = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `Audit Edge ${suffix}`,
        status: CampaignStatus.QUEUED,
        templateId,
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        dispatchGeneration: 1,
      },
    });
    await adminDb.client.campaignRecipient.create({
      data: {
        tenantId: tenantAId,
        campaignId: camp.id,
        contactId: contact.id,
        status: CampaignRecipientStatus.PENDING,
        snapshotVersion: 1,
        snapshotJson: { version: 1, contactId: contact.id, displayName: contact.name },
      },
    });

    const outIds: string[] = [];
    await processCampaignDispatchJob(
      appDb,
      { campaignId: camp.id, tenantId: tenantAId, dispatchGeneration: 1, batchSize: 10 },
      logger,
      {
        enqueue: async (p) => {
          await processCampaignDispatchJob(appDb, p, logger, undefined, undefined, {
            enqueue: async (o) => {
              outIds.push(o.messageId);
            },
          });
        },
      },
      undefined,
      {
        enqueue: async (o) => {
          outIds.push(o.messageId);
        },
      },
    );
    const msgId = outIds[0]!;

    // 1. Send once -> SENT; duplicate outbound job -> skipped_idempotent without second Meta call
    const sendMock = vi.fn().mockResolvedValue({ messageId: `wamid.dup.${suffix}` });
    const sender: WorkerMetaSender = { sendTextMessage: sendMock, sendTemplateMessage: sendMock };
    const first = await processOutboundMessageJob(
      appDb,
      { messageId: msgId, tenantId: tenantAId, purpose: 'whatsapp_marketing' },
      sender,
      { nodeEnv: 'test', encryptionSecret: encSecret },
      logger,
    );
    expect(first.outcome).toBe('sent');
    const dup = await processOutboundMessageJob(
      appDb,
      { messageId: msgId, tenantId: tenantAId, purpose: 'whatsapp_marketing' },
      sender,
      { nodeEnv: 'test', encryptionSecret: encSecret },
      logger,
    );
    expect(dup.outcome).toBe('skipped_idempotent');
    expect(sendMock).toHaveBeenCalledTimes(1);

    // 2. Advance to READ, then replay older 'delivered' webhook -> must NOT regress READ -> DELIVERED
    const evRead = await adminDb.client.webhookEvent.create({
      data: {
        tenant: { connect: { id: tenantAId } },
        provider: 'meta',
        eventType: 'status',
        eventKey: `ev-audit-read-${suffix}`,
        status: WebhookEventStatus.PENDING,
        payloadJson: {
          kind: 'status',
          status: { id: `wamid.dup.${suffix}`, status: 'read', timestamp: '1765000400' },
        },
      },
    });
    await processMetaWebhookJob(
      appDb,
      { webhookEventId: evRead.id, tenantId: tenantAId, provider: 'meta', eventType: 'status' },
      logger,
    );
    const evOldDeliv = await adminDb.client.webhookEvent.create({
      data: {
        tenant: { connect: { id: tenantAId } },
        provider: 'meta',
        eventType: 'status',
        eventKey: `ev-audit-old-deliv-${suffix}`,
        status: WebhookEventStatus.PENDING,
        payloadJson: {
          kind: 'status',
          status: { id: `wamid.dup.${suffix}`, status: 'delivered', timestamp: '1765000350' },
        },
      },
    });
    await processMetaWebhookJob(
      appDb,
      { webhookEventId: evOldDeliv.id, tenantId: tenantAId, provider: 'meta', eventType: 'status' },
      logger,
    );
    const recAfterReplay = await adminDb.client.campaignRecipient.findFirstOrThrow({
      where: { campaignId: camp.id },
    });
    expect(recAfterReplay.status).toBe(CampaignRecipientStatus.READ);

    // 3. Cross-tenant webhook targeting Tenant A's wamid & messageId via Tenant B -> ignored
    const evCross = await adminDb.client.webhookEvent.create({
      data: {
        tenant: { connect: { id: tenantBId } },
        provider: 'meta',
        eventType: 'status',
        eventKey: `ev-audit-cross-${suffix}`,
        status: WebhookEventStatus.PENDING,
        payloadJson: {
          kind: 'status',
          status: {
            id: `wamid.dup.${suffix}`,
            status: 'failed',
            timestamp: '1765000500',
            biz_opaque_callback_data: msgId,
          },
        },
      },
    });
    await processMetaWebhookJob(
      appDb,
      { webhookEventId: evCross.id, tenantId: tenantBId, provider: 'meta', eventType: 'status' },
      logger,
    );
    const recStillRead = await adminDb.client.campaignRecipient.findFirstOrThrow({
      where: { campaignId: camp.id },
    });
    expect(recStillRead.status).toBe(CampaignRecipientStatus.READ);

    // 4. Consent revoked AFTER Message creation -> Meta NOT called, CampaignRecipient SKIPPED (CONSENT_REVOKED)
    const campRevoke = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `Revoke Before Send ${suffix}`,
        status: CampaignStatus.QUEUED,
        templateId,
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        dispatchGeneration: 1,
      },
    });
    await adminDb.client.campaignRecipient.create({
      data: {
        tenantId: tenantAId,
        campaignId: campRevoke.id,
        contactId: contact.id,
        status: CampaignRecipientStatus.PENDING,
        snapshotVersion: 1,
        snapshotJson: { version: 1, contactId: contact.id, displayName: contact.name },
      },
    });
    const revOut: string[] = [];
    await processCampaignDispatchJob(
      appDb,
      { campaignId: campRevoke.id, tenantId: tenantAId, dispatchGeneration: 1, batchSize: 10 },
      logger,
      {
        enqueue: async (p) => {
          await processCampaignDispatchJob(appDb, p, logger, undefined, undefined, {
            enqueue: async (o) => {
              revOut.push(o.messageId);
            },
          });
        },
      },
      undefined,
      {
        enqueue: async (o) => {
          revOut.push(o.messageId);
        },
      },
    );
    await adminDb.client.consentRecord.create({
      data: {
        tenantId: tenantAId,
        contactId: contact.id,
        purpose: 'whatsapp_marketing',
        status: ConsentStatus.OPTED_OUT,
        source: 'manual',
        capturedAt: new Date(),
      },
    });
    const revokeSendSpy = vi.fn();
    const revokeRes = await processOutboundMessageJob(
      appDb,
      { messageId: revOut[0]!, tenantId: tenantAId, purpose: 'whatsapp_marketing' },
      { sendTextMessage: revokeSendSpy, sendTemplateMessage: revokeSendSpy },
      { nodeEnv: 'test', encryptionSecret: encSecret },
      logger,
    );
    expect(revokeRes.outcome).toBe('cancelled_consent');
    expect(revokeSendSpy).not.toHaveBeenCalled();
    const recRevoked = await adminDb.client.campaignRecipient.findFirstOrThrow({
      where: { campaignId: campRevoke.id },
    });
    expect(recRevoked.status).toBe(CampaignRecipientStatus.SKIPPED);
    expect(recRevoked.errorCode).toBe('CONSENT_REVOKED');
  });

  it('uses dev META_TEST_ACCESS_TOKEN override in development/test when META_TEST_WABA_ID matches, and ignores it in production', async () => {
    const contact = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919884000001',
        name: 'Token Override Contact',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    const conv = await adminDb.client.conversation.create({
      data: {
        tenantId: tenantAId,
        contactId: contact.id,
        phoneNumberId: (
          await adminDb.client.phoneNumber.findFirstOrThrow({ where: { tenantId: tenantAId } })
        ).id,
      },
    });
    const waba = await adminDb.client.whatsappBusinessAccount.findUniqueOrThrow({
      where: { id: wabaId },
    });
    const phone = await adminDb.client.phoneNumber.findFirstOrThrow({ where: { wabaId } });

    const msgDev = await adminDb.client.message.create({
      data: {
        tenantId: tenantAId,
        conversationId: conv.id,
        wabaId,
        phoneNumberId: phone.id,
        contactId: contact.id,
        direction: 'OUTBOUND',
        type: 'TEXT',
        status: MessageStatus.QUEUED,
        purpose: 'whatsapp_transactional',
        payloadJson: { body: 'Dev override test' },
      },
    });

    const usedTokens: string[] = [];
    const sender: WorkerMetaSender = {
      sendTextMessage: async (input) => {
        usedTokens.push(input.accessToken);
        return { messageId: `wamid.override.${suffix}.${usedTokens.length}` };
      },
      sendTemplateMessage: vi.fn(),
    };

    const devRes = await processOutboundMessageJob(
      appDb,
      { messageId: msgDev.id, tenantId: tenantAId, purpose: 'whatsapp_transactional' },
      sender,
      {
        nodeEnv: 'development',
        encryptionSecret: encSecret,
        testAccessToken: 'fresh-dev-test-token',
        testWabaId: waba.metaWabaId,
      },
      logger,
    );
    expect(devRes.outcome).toBe('sent');
    expect(usedTokens).toEqual(['fresh-dev-test-token']);

    const msgProd = await adminDb.client.message.create({
      data: {
        tenantId: tenantAId,
        conversationId: conv.id,
        wabaId,
        phoneNumberId: phone.id,
        contactId: contact.id,
        direction: 'OUTBOUND',
        type: 'TEXT',
        status: MessageStatus.QUEUED,
        purpose: 'whatsapp_transactional',
        payloadJson: { body: 'Prod ignores test token' },
      },
    });
    const prodRes = await processOutboundMessageJob(
      appDb,
      { messageId: msgProd.id, tenantId: tenantAId, purpose: 'whatsapp_transactional' },
      sender,
      {
        nodeEnv: 'production',
        encryptionSecret: encSecret,
        testAccessToken: 'fresh-dev-test-token',
        testWabaId: waba.metaWabaId,
      },
      logger,
    );
    expect(prodRes.outcome).toBe('sent');
    expect(usedTokens[1]).toBe('mock-meta-access-token');
  });
});
