import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { UnrecoverableError } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ConsentStatus,
  createDatabaseService,
  type DatabaseService,
  MessageStatus,
  WebhookEventStatus,
} from '@whatsapp-saas/database';
import { createWorkerLogger } from '../logger.js';
import {
  createWorkerMetaSender,
  WorkerMetaSendError,
  type WorkerMetaSender,
} from '../meta/meta-sender.js';
import {
  processOutboundMessageJob,
  RateLimitDeferredError,
} from '../queues/outbound-message.queue.js';
import { processMetaWebhookJob } from '../queues/meta-webhook.queue.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

describe('Phase 8: Outbound Messaging Worker & Webhook Status/Inbound Processing', () => {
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

  it('handles outbound send, transient retry, permanent failure, ambiguous timeout, consent recheck, concurrency, webhook status progression & inbound persistence', async () => {
    const tenant = await adminDb.client.tenant.create({
      data: { name: `P8 Worker ${suffix}`, slug: `p8w-${suffix}` },
    });
    createdTenantIds.push(tenant.id);

    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenant.id,
        metaWabaId: `p8w_waba_${suffix}`,
        displayName: 'WABA',
        status: 'CONNECTED',
      },
    });
    const phone = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenant.id,
        wabaId: waba.id,
        metaPhoneNumberId: `1234567890`,
        displayPhoneNumber: '+91 98000 00002',
        status: 'CONNECTED',
      },
    });
    const contact = await adminDb.client.contact.create({
      data: {
        tenantId: tenant.id,
        phoneE164: '+919876543211',
        name: 'Worker Contact',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    const conv = await adminDb.client.conversation.create({
      data: { tenantId: tenant.id, phoneNumberId: phone.id, contactId: contact.id },
    });

    const createQueuedMsg = (key: string, purpose = 'whatsapp_transactional') =>
      adminDb.client.message.create({
        data: {
          tenantId: tenant.id,
          conversationId: conv.id,
          wabaId: waba.id,
          phoneNumberId: phone.id,
          contactId: contact.id,
          direction: 'OUTBOUND',
          type: 'TEXT',
          status: MessageStatus.QUEUED,
          purpose,
          idempotencyKey: key,
          payloadJson: { body: 'Hello' },
        },
      });

    const [msgRetry, msgPerm, msgTimeout, msgConsent, msgConc] = await Promise.all([
      createQueuedMsg(`retry-${suffix}`),
      createQueuedMsg(`perm-${suffix}`),
      createQueuedMsg(`timeout-${suffix}`),
      createQueuedMsg(`consent-${suffix}`, 'whatsapp_marketing'),
      createQueuedMsg(`conc-${suffix}`),
    ]);

    const cfg = {
      nodeEnv: 'test',
      encryptionSecret: 'test_secret_min_32_characters_long_123',
      testAccessToken: 'meta_tok_test',
      testWabaId: waba.metaWabaId,
    };

    // 1. Transient failure -> QUEUED -> retry succeeds -> SENT
    let calls = 0;
    const retrySender: WorkerMetaSender = {
      sendTextMessage: vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          throw new WorkerMetaSendError('META_API_TRANSIENT', '503', 'TRANSIENT');
        }
        return { messageId: `wamid.ok.${suffix}` };
      }),
      sendTemplateMessage: vi.fn(),
    };

    await expect(
      processOutboundMessageJob(
        appDb,
        { messageId: msgRetry.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
        retrySender,
        cfg,
        logger,
      ),
    ).rejects.toThrow();

    const okRes = await processOutboundMessageJob(
      appDb,
      { messageId: msgRetry.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
      retrySender,
      cfg,
      logger,
    );
    expect(okRes.outcome).toBe('sent');

    // Duplicate job skipped idempotently
    const dupRes = await processOutboundMessageJob(
      appDb,
      { messageId: msgRetry.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
      retrySender,
      cfg,
      logger,
    );
    expect(dupRes.outcome).toBe('skipped_idempotent');

    // 2. Permanent failure -> FAILED + UnrecoverableError
    const permSender: WorkerMetaSender = {
      sendTextMessage: vi.fn(async () => {
        throw new WorkerMetaSendError('META_API_PERMANENT', 'Invalid param', 'PERMANENT', '100');
      }),
      sendTemplateMessage: vi.fn(),
    };
    await expect(
      processOutboundMessageJob(
        appDb,
        { messageId: msgPerm.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
        permSender,
        cfg,
        logger,
      ),
    ).rejects.toThrow(UnrecoverableError);

    // 3. Ambiguous timeout -> UNKNOWN (not FAILED) + UnrecoverableError (never blind resend)
    const timeoutSender: WorkerMetaSender = {
      sendTextMessage: vi.fn(async () => {
        throw new WorkerMetaSendError(
          'META_API_AMBIGUOUS_TIMEOUT',
          'Timed out',
          'AMBIGUOUS_TIMEOUT',
        );
      }),
      sendTemplateMessage: vi.fn(),
    };
    await expect(
      processOutboundMessageJob(
        appDb,
        { messageId: msgTimeout.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
        timeoutSender,
        cfg,
        logger,
      ),
    ).rejects.toThrow(UnrecoverableError);
    expect(timeoutSender.sendTextMessage).toHaveBeenCalledTimes(1);
    const timeoutRow = await adminDb.client.message.findUniqueOrThrow({
      where: { id: msgTimeout.id },
    });
    expect(timeoutRow.status).toBe(MessageStatus.UNKNOWN);
    expect(timeoutRow.failedAt).toBeNull();
    expect(timeoutRow.failureCode).toBe('META_API_AMBIGUOUS_TIMEOUT');

    // 4. Consent revoked after enqueue -> CANCELLED, zero Meta calls
    await adminDb.client.contact.update({
      where: { id: contact.id },
      data: { consentStatus: ConsentStatus.OPTED_OUT },
    });
    const consentSender: WorkerMetaSender = {
      sendTextMessage: vi.fn(),
      sendTemplateMessage: vi.fn(),
    };
    const cancelRes = await processOutboundMessageJob(
      appDb,
      { messageId: msgConsent.id, tenantId: tenant.id, purpose: 'whatsapp_marketing' },
      consentSender,
      cfg,
      logger,
    );
    expect(cancelRes.outcome).toBe('cancelled_consent');
    expect(consentSender.sendTextMessage).not.toHaveBeenCalled();

    // 4b. Older marketing OPTED_OUT still cancels send even with >50 newer transactional records
    const crowdedContact = await adminDb.client.contact.create({
      data: {
        tenantId: tenant.id,
        phoneE164: '+919879900001',
        name: 'Crowded Worker Contact',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    const baseTime = new Date('2026-11-01T10:00:00.000Z');
    await adminDb.client.consentRecord.create({
      data: {
        tenantId: tenant.id,
        contactId: crowdedContact.id,
        purpose: 'whatsapp_marketing',
        status: ConsentStatus.OPTED_OUT,
        source: 'webhook',
        capturedAt: baseTime,
      },
    });
    await adminDb.client.consentRecord.createMany({
      data: Array.from({ length: 55 }, (_, i) => ({
        tenantId: tenant.id,
        contactId: crowdedContact.id,
        purpose: 'whatsapp_transactional',
        status: ConsentStatus.OPTED_IN,
        source: 'api',
        capturedAt: new Date(baseTime.getTime() + (i + 1) * 60_000),
      })),
    });
    const crowdedConv = await adminDb.client.conversation.create({
      data: {
        tenantId: tenant.id,
        contactId: crowdedContact.id,
        phoneNumberId: phone.id,
      },
    });
    const msgCrowded = await adminDb.client.message.create({
      data: {
        tenantId: tenant.id,
        conversationId: crowdedConv.id,
        wabaId: waba.id,
        phoneNumberId: phone.id,
        contactId: crowdedContact.id,
        direction: 'OUTBOUND',
        type: 'TEXT',
        status: MessageStatus.QUEUED,
        purpose: 'whatsapp_marketing',
        idempotencyKey: `crowded-${suffix}`,
        payloadJson: { body: 'Promo' },
      },
    });
    const crowdedCancelRes = await processOutboundMessageJob(
      appDb,
      { messageId: msgCrowded.id, tenantId: tenant.id, purpose: 'whatsapp_marketing' },
      consentSender,
      cfg,
      logger,
    );
    expect(crowdedCancelRes.outcome).toBe('cancelled_consent');
    expect(consentSender.sendTextMessage).not.toHaveBeenCalled();

    // 5. Concurrent worker claim -> only one sends
    const concSender: WorkerMetaSender = {
      sendTextMessage: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { messageId: `wamid.conc.${suffix}` };
      }),
      sendTemplateMessage: vi.fn(),
    };
    const [cr1, cr2] = await Promise.all([
      processOutboundMessageJob(
        appDb,
        { messageId: msgConc.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
        concSender,
        cfg,
        logger,
      ),
      processOutboundMessageJob(
        appDb,
        { messageId: msgConc.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
        concSender,
        cfg,
        logger,
      ),
    ]);
    expect([cr1.outcome, cr2.outcome].sort()).toEqual(['sent', 'skipped_idempotent']);
    expect(concSender.sendTextMessage).toHaveBeenCalledTimes(1);

    // 6. Webhook status progression (DELIVERED -> READ, out-of-order SENT does not regress READ)
    const createStatusWh = (key: string, st: string, ts: string) =>
      adminDb.client.webhookEvent.create({
        data: {
          tenantId: tenant.id,
          provider: 'meta',
          eventKey: key,
          eventType: 'status',
          status: WebhookEventStatus.PENDING,
          payloadJson: {
            kind: 'status',
            status: { id: `wamid.ok.${suffix}`, status: st, timestamp: ts },
          },
        },
      });

    const [whRead, whOldSent] = await Promise.all([
      createStatusWh(`st_read_${suffix}`, 'read', '1733200200'),
      createStatusWh(`st_sent_${suffix}`, 'sent', '1733200100'),
    ]);

    await processMetaWebhookJob(
      appDb,
      { webhookEventId: whRead.id, tenantId: tenant.id, provider: 'meta', eventType: 'status' },
      logger,
    );
    await processMetaWebhookJob(
      appDb,
      { webhookEventId: whOldSent.id, tenantId: tenant.id, provider: 'meta', eventType: 'status' },
      logger,
    );

    const afterStatus = await adminDb.client.message.findUniqueOrThrow({
      where: { id: msgRetry.id },
    });
    expect(afterStatus.status).toBe(MessageStatus.READ);

    // 7. Inbound message webhook persistence
    const inboundWh = await adminDb.client.webhookEvent.create({
      data: {
        tenantId: tenant.id,
        provider: 'meta',
        eventKey: `inb_${suffix}`,
        eventType: 'message',
        status: WebhookEventStatus.PENDING,
        payloadJson: {
          kind: 'message',
          phoneNumberId: '1234567890',
          message: {
            id: `wamid.in.${suffix}`,
            from: '919899999999',
            type: 'text',
            timestamp: '1733200300',
            text: { body: 'Hi support!' },
          },
        },
      },
    });
    await processMetaWebhookJob(
      appDb,
      { webhookEventId: inboundWh.id, tenantId: tenant.id, provider: 'meta', eventType: 'message' },
      logger,
    );

    const inboundMsg = await adminDb.client.message.findFirst({
      where: { tenantId: tenant.id, metaMessageId: `wamid.in.${suffix}` },
    });
    expect(inboundMsg).not.toBeNull();
    expect(inboundMsg?.direction).toBe('INBOUND');

    // 8. Duplicate inbound message & duplicate status webhook do not create duplicate rows/events
    const dupInboundWh = await adminDb.client.webhookEvent.create({
      data: {
        tenantId: tenant.id,
        provider: 'meta',
        eventKey: `inb_dup_${suffix}`,
        eventType: 'message',
        status: WebhookEventStatus.PENDING,
        payloadJson: {
          kind: 'message',
          phoneNumberId: '1234567890',
          message: {
            id: `wamid.in.${suffix}`,
            from: '919899999999',
            type: 'text',
            timestamp: '1733200300',
            text: { body: 'Hi support!' },
          },
        },
      },
    });
    await processMetaWebhookJob(
      appDb,
      {
        webhookEventId: dupInboundWh.id,
        tenantId: tenant.id,
        provider: 'meta',
        eventType: 'message',
      },
      logger,
    );
    const inboundCount = await adminDb.client.message.count({
      where: { tenantId: tenant.id, metaMessageId: `wamid.in.${suffix}` },
    });
    expect(inboundCount).toBe(1);

    const dupStatusWh = await createStatusWh(`st_read_dup_${suffix}`, 'read', '1733200200');
    await processMetaWebhookJob(
      appDb,
      {
        webhookEventId: dupStatusWh.id,
        tenantId: tenant.id,
        provider: 'meta',
        eventType: 'status',
      },
      logger,
    );
    const readEventsCount = await adminDb.client.messageEvent.count({
      where: { tenantId: tenant.id, messageId: msgRetry.id, eventType: MessageStatus.READ },
    });
    expect(readEventsCount).toBe(1);

    // 9. Ambiguous post-dispatch ECONNRESET vs pre-connect ECONNREFUSED classification & rate-limit deferral
    const resetSender = createWorkerMetaSender('v26.0', (async () => {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    }) as unknown as typeof fetch);
    const refusedSender = createWorkerMetaSender('v26.0', (async () => {
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    }) as unknown as typeof fetch);

    const [msgReset, msgRate] = await Promise.all([
      createQueuedMsg(`reset-${suffix}`),
      createQueuedMsg(`rate-${suffix}`),
    ]);

    await expect(
      refusedSender.sendTextMessage({
        phoneNumberId: '1234567890',
        accessToken: 'tok',
        to: '919876543211',
        body: 'Hi',
      }),
    ).rejects.toMatchObject({ category: 'TRANSIENT' });

    await expect(
      processOutboundMessageJob(
        appDb,
        { messageId: msgReset.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
        resetSender,
        cfg,
        logger,
      ),
    ).rejects.toThrow(UnrecoverableError);

    const resetRow = await adminDb.client.message.findUniqueOrThrow({ where: { id: msgReset.id } });
    expect(resetRow.status).toBe(MessageStatus.UNKNOWN);
    expect(resetRow.failedAt).toBeNull();
    expect(resetRow.failureCode).toBe('META_API_AMBIGUOUS_NETWORK');

    // Numeric timestamp on duplicate READ webhook collapses cleanly to the same providerEventId
    const numericDupReadWh = await adminDb.client.webhookEvent.create({
      data: {
        tenantId: tenant.id,
        provider: 'meta',
        eventKey: `st_read_num_${suffix}`,
        eventType: 'status',
        status: WebhookEventStatus.PENDING,
        payloadJson: {
          kind: 'status',
          status: { id: `wamid.ok.${suffix}`, status: 'READ', timestamp: 1733200200 },
        },
      },
    });
    await processMetaWebhookJob(
      appDb,
      {
        webhookEventId: numericDupReadWh.id,
        tenantId: tenant.id,
        provider: 'meta',
        eventType: 'status',
      },
      logger,
    );
    const readEventsAfterNumeric = await adminDb.client.messageEvent.count({
      where: { tenantId: tenant.id, messageId: msgRetry.id, eventType: MessageStatus.READ },
    });
    expect(readEventsAfterNumeric).toBe(1);

    await expect(
      processOutboundMessageJob(
        appDb,
        { messageId: msgRate.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
        retrySender,
        cfg,
        logger,
        {
          consume: async () => {
            throw new Error('Redis down');
          },
        },
      ),
    ).rejects.toThrow(RateLimitDeferredError);

    const rateRow = await adminDb.client.message.findUniqueOrThrow({ where: { id: msgRate.id } });
    expect(rateRow.status).toBe(MessageStatus.QUEUED);
    expect(rateRow.attemptCount).toBe(0);
  });

  it('marks message UNKNOWN and never re-queues or resends if worker fails after Meta acceptance before persisting wamid', async () => {
    const tenant = await adminDb.client.tenant.create({
      data: { name: `Crash Tenant ${suffix}`, slug: `crash-${suffix}` },
    });
    createdTenantIds.push(tenant.id);
    const contact = await adminDb.client.contact.create({
      data: {
        tenantId: tenant.id,
        phoneE164: '+14155550199',
      },
    });
    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenant.id,
        metaWabaId: `waba_crash_${suffix}`,
        displayName: 'Crash WABA',
        status: 'CONNECTED',
      },
    });
    const phone = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenant.id,
        wabaId: waba.id,
        metaPhoneNumberId: `pn_crash_${suffix}`,
        displayPhoneNumber: '+14155550199',
        status: 'CONNECTED',
      },
    });
    const conv = await adminDb.client.conversation.create({
      data: { tenantId: tenant.id, phoneNumberId: phone.id, contactId: contact.id },
    });
    const msgCrash = await adminDb.client.message.create({
      data: {
        tenantId: tenant.id,
        conversationId: conv.id,
        wabaId: waba.id,
        phoneNumberId: phone.id,
        contactId: contact.id,
        direction: 'OUTBOUND',
        type: 'TEXT',
        status: MessageStatus.QUEUED,
        purpose: 'whatsapp_transactional',
        payloadJson: { body: 'Crash right after Meta accept' },
      },
    });

    const logger = createWorkerLogger('silent');
    const cfg = {
      encryptionSecret: 'test-encryption-secret-32-chars!!',
      testAccessToken: 'test-meta-token',
      testWabaId: waba.metaWabaId,
      nodeEnv: 'test',
    };

    let metaAcceptCount = 0;
    const crashSender: WorkerMetaSender = {
      async sendTextMessage() {
        metaAcceptCount += 1;
        return { messageId: `wamid.crash.accept.${suffix}` };
      },
      async sendTemplateMessage() {
        metaAcceptCount += 1;
        return { messageId: `wamid.crash.tpl.${suffix}` };
      },
    };

    // Simulate a failure on the SENT + wamid DB persistence right after Meta accepts
    let injectedPersistCrash = false;
    const crashingAppDb = {
      withTenantContext: (tenantId: string, fn: (tx: unknown) => Promise<unknown>) =>
        appDb.withTenantContext(tenantId, async (realTx) => {
          const proxiedTx = new Proxy(realTx as object, {
            get(txTarget, txProp) {
              if (txProp === 'message') {
                const realMsg = (txTarget as Record<string, unknown>)['message'] as object;
                return new Proxy(realMsg, {
                  get(mTarget, mProp) {
                    if (mProp === 'update') {
                      return async (args: { data?: { status?: string } }) => {
                        if (!injectedPersistCrash && args?.data?.status === MessageStatus.SENT) {
                          injectedPersistCrash = true;
                          throw new Error('Simulated crash before persisting wamid');
                        }
                        return (mTarget as { update: (a: unknown) => Promise<unknown> }).update(
                          args,
                        );
                      };
                    }
                    return Reflect.get(mTarget, mProp);
                  },
                });
              }
              return Reflect.get(txTarget, txProp);
            },
          });
          return fn(proxiedTx);
        }),
    } as unknown as DatabaseService;

    await expect(
      processOutboundMessageJob(
        crashingAppDb,
        { messageId: msgCrash.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
        crashSender,
        cfg,
        logger,
      ),
    ).rejects.toThrow(UnrecoverableError);

    expect(metaAcceptCount).toBe(1);
    const afterCrash = await adminDb.client.message.findUniqueOrThrow({
      where: { id: msgCrash.id },
    });
    expect(afterCrash.status).toBe(MessageStatus.UNKNOWN);
    expect(afterCrash.metaMessageId).toBeNull();
    expect(afterCrash.failedAt).toBeNull();
    expect(afterCrash.failureCode).toBe('META_ACCEPT_PERSIST_FAILED');

    // Re-running the worker job for an UNKNOWN message must skip without calling Meta again
    const secondRun = await processOutboundMessageJob(
      appDb,
      { messageId: msgCrash.id, tenantId: tenant.id, purpose: 'whatsapp_transactional' },
      crashSender,
      cfg,
      logger,
    );
    expect(secondRun.outcome).toBe('skipped_idempotent');
    expect(metaAcceptCount).toBe(1);
  });
});
