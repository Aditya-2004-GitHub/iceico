import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabaseService,
  type DatabaseService,
  MessageStatus,
  WebhookEventStatus,
} from '@whatsapp-saas/database';
import { createWorkerLogger } from '../logger.js';
import { processMetaWebhookJob } from '../queues/meta-webhook.queue.js';
import type { WorkerOutboxRecord, WorkerRealtimePublisher } from '../realtime/outbox-publisher.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

describe('Phase 9: Worker OutboxEvent & Realtime Webhook Relay', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    if (!adminUrl || !appUrl) {
      throw new Error('DATABASE_URL and APP_DATABASE_URL are required');
    }
    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl });
    await Promise.all([adminDb.connect(), appDb.connect()]);
  });

  afterAll(async () => {
    if (adminDb && createdTenantIds.length > 0) {
      await adminDb.client.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
    }
    await Promise.all([adminDb?.disconnect(), appDb?.disconnect()]);
  });

  it('publishes post-commit OutboxEvents for inbound messages, ignores duplicates, and emits status updates', async () => {
    const tenant = await adminDb.client.tenant.create({
      data: { name: `P9 Worker Tenant ${suffix}`, slug: `p9w-${suffix}` },
    });
    createdTenantIds.push(tenant.id);

    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenant.id,
        metaWabaId: `p9w_waba_${suffix}`,
        displayName: 'WABA P9',
        status: 'CONNECTED',
      },
    });
    const phone = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenant.id,
        wabaId: waba.id,
        metaPhoneNumberId: `pn_p9_${suffix}`,
        displayPhoneNumber: '+91 98000 33333',
        status: 'CONNECTED',
      },
    });

    const publishedEvents: WorkerOutboxRecord[] = [];
    const publisher: WorkerRealtimePublisher = {
      async publishOutboxEvents(_tenantId, events) {
        publishedEvents.push(...events);
      },
    };
    const logger = createWorkerLogger('silent');

    // 1. Inbound message creates conversation, increments unreadCount, and publishes OutboxEvents
    const inboundWh = await adminDb.client.webhookEvent.create({
      data: {
        tenantId: tenant.id,
        provider: 'meta',
        eventKey: `p9_in_${suffix}`,
        eventType: 'message',
        status: WebhookEventStatus.PENDING,
        payloadJson: {
          kind: 'message',
          phoneNumberId: phone.metaPhoneNumberId,
          message: {
            id: `wamid.p9.in.${suffix}`,
            from: '919876543299',
            timestamp: '1733200000',
            type: 'text',
            text: { body: 'Hi team, need support!' },
          },
        },
      },
    });

    await processMetaWebhookJob(
      appDb,
      { webhookEventId: inboundWh.id, tenantId: tenant.id, provider: 'meta', eventType: 'message' },
      logger,
      { realtimePublisher: publisher },
    );

    const conv = await adminDb.client.conversation.findFirstOrThrow({
      where: { tenantId: tenant.id, phoneNumberId: phone.id },
    });
    expect(conv.unreadCount).toBe(1);
    expect(conv.lastMessagePreview).toBe('Hi team, need support!');
    expect(publishedEvents.map((e) => e.eventType)).toEqual([
      'conversation.created',
      'conversation.unread.updated',
      'message.created',
    ]);

    // 2. Duplicate inbound webhook with same metaMessageId must NOT bump unreadCount or publish
    const dupInboundWh = await adminDb.client.webhookEvent.create({
      data: {
        tenantId: tenant.id,
        provider: 'meta',
        eventKey: `p9_in_dup_${suffix}`,
        eventType: 'message',
        status: WebhookEventStatus.PENDING,
        payloadJson: {
          kind: 'message',
          phoneNumberId: phone.metaPhoneNumberId,
          message: {
            id: `wamid.p9.in.${suffix}`,
            from: '919876543299',
            timestamp: '1733200000',
            type: 'text',
            text: { body: 'Hi team, need support!' },
          },
        },
      },
    });

    const countBeforeDup = publishedEvents.length;
    await processMetaWebhookJob(
      appDb,
      {
        webhookEventId: dupInboundWh.id,
        tenantId: tenant.id,
        provider: 'meta',
        eventType: 'message',
      },
      logger,
      { realtimePublisher: publisher },
    );
    const convAfterDup = await adminDb.client.conversation.findUniqueOrThrow({
      where: { id: conv.id },
    });
    expect(convAfterDup.unreadCount).toBe(1);
    expect(publishedEvents.length).toBe(countBeforeDup);

    // 3. Status webhook on an outbound message emits message.status.updated
    const contact = await adminDb.client.contact.findFirstOrThrow({
      where: { tenantId: tenant.id },
    });
    await adminDb.client.message.create({
      data: {
        tenantId: tenant.id,
        conversationId: conv.id,
        wabaId: waba.id,
        phoneNumberId: phone.id,
        contactId: contact.id,
        direction: 'OUTBOUND',
        type: 'TEXT',
        status: MessageStatus.SENT,
        metaMessageId: `wamid.p9.out.${suffix}`,
        payloadJson: { body: 'Support reply' },
      },
    });

    const readWh = await adminDb.client.webhookEvent.create({
      data: {
        tenantId: tenant.id,
        provider: 'meta',
        eventKey: `p9_read_${suffix}`,
        eventType: 'status',
        status: WebhookEventStatus.PENDING,
        payloadJson: {
          kind: 'status',
          status: {
            id: `wamid.p9.out.${suffix}`,
            status: 'read',
            timestamp: '1733200100',
          },
        },
      },
    });

    await processMetaWebhookJob(
      appDb,
      { webhookEventId: readWh.id, tenantId: tenant.id, provider: 'meta', eventType: 'status' },
      logger,
      { realtimePublisher: publisher },
    );

    const statusEvents = publishedEvents.filter((e) => e.eventType === 'message.status.updated');
    expect(statusEvents).toHaveLength(1);
    expect((statusEvents[0]!.payloadJson as Record<string, unknown>)['status']).toBe('READ');

    // 4. Concurrent duplicate metaMessageId & distinct metaMessageId webhooks keep unreadCount exact
    const concDup1 = await adminDb.client.webhookEvent.create({
      data: {
        tenantId: tenant.id,
        provider: 'meta',
        eventKey: `p9_conc_dup1_${suffix}`,
        eventType: 'message',
        status: WebhookEventStatus.PENDING,
        payloadJson: {
          kind: 'message',
          phoneNumberId: phone.metaPhoneNumberId,
          message: {
            id: `wamid.p9.conc.dup.${suffix}`,
            from: '919876543299',
            timestamp: '1733200200',
            type: 'text',
            text: { body: 'Concurrent duplicate' },
          },
        },
      },
    });
    const concDup2 = await adminDb.client.webhookEvent.create({
      data: {
        tenantId: tenant.id,
        provider: 'meta',
        eventKey: `p9_conc_dup2_${suffix}`,
        eventType: 'message',
        status: WebhookEventStatus.PENDING,
        payloadJson: {
          kind: 'message',
          phoneNumberId: phone.metaPhoneNumberId,
          message: {
            id: `wamid.p9.conc.dup.${suffix}`,
            from: '919876543299',
            timestamp: '1733200200',
            type: 'text',
            text: { body: 'Concurrent duplicate' },
          },
        },
      },
    });
    const concDistinct = await adminDb.client.webhookEvent.create({
      data: {
        tenantId: tenant.id,
        provider: 'meta',
        eventKey: `p9_conc_dist_${suffix}`,
        eventType: 'message',
        status: WebhookEventStatus.PENDING,
        payloadJson: {
          kind: 'message',
          phoneNumberId: phone.metaPhoneNumberId,
          message: {
            id: `wamid.p9.conc.dist.${suffix}`,
            from: '919876543299',
            timestamp: '1733200201',
            type: 'text',
            text: { body: 'Concurrent distinct' },
          },
        },
      },
    });

    await Promise.all([
      processMetaWebhookJob(
        appDb,
        {
          webhookEventId: concDup1.id,
          tenantId: tenant.id,
          provider: 'meta',
          eventType: 'message',
        },
        logger,
        { realtimePublisher: publisher },
      ),
      processMetaWebhookJob(
        appDb,
        {
          webhookEventId: concDup2.id,
          tenantId: tenant.id,
          provider: 'meta',
          eventType: 'message',
        },
        logger,
        { realtimePublisher: publisher },
      ),
      processMetaWebhookJob(
        appDb,
        {
          webhookEventId: concDistinct.id,
          tenantId: tenant.id,
          provider: 'meta',
          eventType: 'message',
        },
        logger,
        { realtimePublisher: publisher },
      ),
    ]);

    const convAfterConc = await adminDb.client.conversation.findUniqueOrThrow({
      where: { id: conv.id },
    });
    // Started at 1 + 1 (conc.dup) + 1 (conc.dist) = 3
    expect(convAfterConc.unreadCount).toBe(3);
  });
});
