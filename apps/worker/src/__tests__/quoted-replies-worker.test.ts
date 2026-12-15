import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ConsentStatus,
  ConversationStatus,
  createDatabaseService,
  type DatabaseService,
  MessageDirection,
  MessageStatus,
  MessageType,
  PhoneNumberStatus,
  Prisma,
  WabaStatus,
  WebhookEventStatus,
} from '@whatsapp-saas/database';
import { createWorkerLogger } from '../logger.js';
import { createWorkerMetaSender } from '../meta/meta-sender.js';
import { processMetaWebhookJob } from '../queues/meta-webhook.queue.js';
import { processOutboundMessageJob } from '../queues/outbound-message.queue.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL']!;
const appUrl = process.env['APP_DATABASE_URL']!;

describe('WhatsApp Quoted Replies Worker Integration', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  const logger = createWorkerLogger('silent');
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  let tenantAId = '';
  let tenantBId = '';
  let wabaAId = '';
  let phoneAId = '';
  const metaPhoneA = `pn-qr-${suffix}`;
  let contactAId = '';
  let contactAPhone = '';
  let convAId = '';
  let originalMsgId = '';
  const originalWamid = `wamid.orig.${suffix}`;
  const tenantBWamid = `wamid.tenantb.${suffix}`;

  beforeAll(async () => {
    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl });
    await Promise.all([adminDb.connect(), appDb.connect()]);

    const plan = await adminDb.client.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    const [tA, tB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `QR Worker A ${suffix}`, slug: `qrw-a-${suffix}`, planId: plan.id },
      }),
      adminDb.client.tenant.create({
        data: { name: `QR Worker B ${suffix}`, slug: `qrw-b-${suffix}`, planId: plan.id },
      }),
    ]);
    tenantAId = tA.id;
    tenantBId = tB.id;
    createdTenantIds.push(tenantAId, tenantBId);

    const [wA, wB] = await Promise.all([
      adminDb.client.whatsappBusinessAccount.create({
        data: {
          tenantId: tenantAId,
          metaWabaId: `waba-qrw-a-${suffix}`,
          displayName: 'QRW A',
          status: WabaStatus.CONNECTED,
          credentialRef: 'enc:v1:stub',
        },
      }),
      adminDb.client.whatsappBusinessAccount.create({
        data: {
          tenantId: tenantBId,
          metaWabaId: `waba-qrw-b-${suffix}`,
          displayName: 'QRW B',
          status: WabaStatus.CONNECTED,
          credentialRef: 'enc:v1:stub',
        },
      }),
    ]);
    wabaAId = wA.id;

    const [pA, pB] = await Promise.all([
      adminDb.client.phoneNumber.create({
        data: {
          tenantId: tenantAId,
          wabaId: wabaAId,
          metaPhoneNumberId: metaPhoneA,
          displayPhoneNumber: '+15559000001',
          status: PhoneNumberStatus.CONNECTED,
        },
      }),
      adminDb.client.phoneNumber.create({
        data: {
          tenantId: tenantBId,
          wabaId: wB.id,
          metaPhoneNumberId: `pn-qrb-${suffix}`,
          displayPhoneNumber: '+15559000002',
          status: PhoneNumberStatus.CONNECTED,
        },
      }),
    ]);
    phoneAId = pA.id;

    contactAPhone = `+1555600${Math.floor(1000 + Math.random() * 8999)}`;
    const [cA, cB] = await Promise.all([
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: contactAPhone,
          name: 'Alice',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantBId,
          phoneE164: `+1555601${Math.floor(1000 + Math.random() * 8999)}`,
          name: 'Bob',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
    ]);
    contactAId = cA.id;

    await adminDb.client.consentRecord.create({
      data: {
        tenantId: tenantAId,
        contactId: contactAId,
        status: ConsentStatus.OPTED_IN,
        purpose: 'whatsapp_transactional',
        source: 'test',
      },
    });

    const [convA, convB] = await Promise.all([
      adminDb.client.conversation.create({
        data: {
          tenantId: tenantAId,
          phoneNumberId: phoneAId,
          contactId: contactAId,
          status: ConversationStatus.OPEN,
          lastMessageAt: new Date(),
        },
      }),
      adminDb.client.conversation.create({
        data: {
          tenantId: tenantBId,
          phoneNumberId: pB.id,
          contactId: cB.id,
          status: ConversationStatus.OPEN,
          lastMessageAt: new Date(),
        },
      }),
    ]);
    convAId = convA.id;

    const orig = await adminDb.client.message.create({
      data: {
        tenantId: tenantAId,
        conversationId: convAId,
        wabaId: wabaAId,
        phoneNumberId: phoneAId,
        contactId: contactAId,
        direction: MessageDirection.INBOUND,
        type: MessageType.TEXT,
        status: MessageStatus.DELIVERED,
        purpose: 'whatsapp_inbound',
        metaMessageId: originalWamid,
        payloadJson: { body: 'Earlier customer message' },
        deliveredAt: new Date(),
      },
    });
    originalMsgId = orig.id;

    await adminDb.client.message.create({
      data: {
        tenantId: tenantBId,
        conversationId: convB.id,
        wabaId: wB.id,
        phoneNumberId: pB.id,
        contactId: cB.id,
        direction: MessageDirection.INBOUND,
        type: MessageType.TEXT,
        status: MessageStatus.DELIVERED,
        purpose: 'whatsapp_inbound',
        metaMessageId: tenantBWamid,
        payloadJson: { body: 'Other tenant message' },
        deliveredAt: new Date(),
      },
    });
  });

  afterAll(async () => {
    for (const tid of createdTenantIds) {
      await adminDb.client.tenant.delete({ where: { id: tid } }).catch(() => {});
    }
    await Promise.all([adminDb.disconnect(), appDb.disconnect()]);
  });

  it('includes context.message_id in Meta Cloud API payload when sending a quoted reply', async () => {
    const outMsg = await adminDb.client.message.create({
      data: {
        tenantId: tenantAId,
        conversationId: convAId,
        wabaId: wabaAId,
        phoneNumberId: phoneAId,
        contactId: contactAId,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.TEXT,
        status: MessageStatus.QUEUED,
        purpose: 'whatsapp_transactional',
        replyToMessageId: originalMsgId,
        replyToMetaMessageId: originalWamid,
        payloadJson: { body: 'Quoted answer' },
      },
    });

    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({ messages: [{ id: `wamid.out.${suffix}` }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const sender = createWorkerMetaSender('v27.0', fetchMock as unknown as typeof fetch, 5000);

    await processOutboundMessageJob(
      appDb,
      { messageId: outMsg.id, tenantId: tenantAId, purpose: 'whatsapp_transactional' },
      sender,
      {
        nodeEnv: 'development',
        encryptionSecret: 'test_encryption_secret_32_characters_long',
        testWabaId: `waba-qrw-a-${suffix}`,
        testAccessToken: 'dev-token',
      },
      logger,
    );

    expect(capturedBodies).toHaveLength(1);
    expect(capturedBodies[0]!['context']).toEqual({ message_id: originalWamid });
  });

  it('resolves inbound context.id, preserves unresolvable or cross-tenant references, handles malformed context, and remains idempotent', async () => {
    const contactDigits = contactAPhone.replace(/^\+/, '');
    const publishedEvents: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
    const realtimePublisher = {
      publishOutboxEvents: vi.fn(
        async (_tenantId: string, events: Array<{ eventType: string; payloadJson: unknown }>) => {
          for (const e of events) {
            publishedEvents.push({
              eventType: e.eventType,
              payload: e.payloadJson as Record<string, unknown>,
            });
          }
        },
      ),
    };

    const runWebhook = async (rawMsg: Record<string, unknown>, idSuffix: string) => {
      const ev = await adminDb.client.webhookEvent.create({
        data: {
          tenantId: tenantAId,
          provider: 'meta',
          eventKey: `qr-ev-${suffix}-${idSuffix}`,
          eventType: 'message',
          status: WebhookEventStatus.PENDING,
          payloadJson: {
            kind: 'message',
            phoneNumberId: metaPhoneA,
            contact: { wa_id: contactDigits, profile: { name: 'Alice' } },
            message: rawMsg,
          } as Prisma.InputJsonValue,
        },
      });
      await processMetaWebhookJob(
        appDb,
        { webhookEventId: ev.id, tenantId: tenantAId, provider: 'meta', eventType: 'message' },
        logger,
        { realtimePublisher },
      );
    };

    // 1. Valid context.id matching older local message + duplicate delivery
    const replyWamid = `wamid.in.reply.${suffix}`;
    const validMsg = {
      id: replyWamid,
      from: contactDigits,
      timestamp: String(Math.floor(Date.now() / 1000)),
      type: 'text',
      text: { body: 'Replying to your earlier note' },
      context: { id: originalWamid, from: contactDigits },
    };
    await runWebhook(validMsg, '1');
    await runWebhook(validMsg, '1-dup');

    const resolvedRows = await adminDb.client.message.findMany({
      where: { tenantId: tenantAId, metaMessageId: replyWamid },
    });
    expect(resolvedRows).toHaveLength(1);
    expect(resolvedRows[0]!.replyToMessageId).toBe(originalMsgId);
    expect(resolvedRows[0]!.replyToMetaMessageId).toBe(originalWamid);

    const msgCreatedEvt = publishedEvents.find((e) => e.eventType === 'message.created');
    expect((msgCreatedEvt?.payload['message'] as Record<string, unknown>)['replyToMessageId']).toBe(
      originalMsgId,
    );

    // 2. Unresolvable context.id (e.g. older than history or cross-tenant wamid) -> preserves external ref, replyToMessageId null
    const crossWamid = `wamid.in.cross.${suffix}`;
    await runWebhook(
      {
        id: crossWamid,
        from: contactDigits,
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'text',
        text: { body: 'Cross or missing quote' },
        context: { id: tenantBWamid },
      },
      '2',
    );
    const crossRow = await adminDb.client.message.findFirstOrThrow({
      where: { tenantId: tenantAId, metaMessageId: crossWamid },
    });
    expect(crossRow.replyToMessageId).toBeNull();
    expect(crossRow.replyToMetaMessageId).toBe(tenantBWamid);

    // 3. Malformed context -> message persisted normally with null reply refs
    const malWamid = `wamid.in.mal.${suffix}`;
    await runWebhook(
      {
        id: malWamid,
        from: contactDigits,
        timestamp: String(Math.floor(Date.now() / 1000)),
        type: 'text',
        text: { body: 'Malformed context test' },
        context: 'not-an-object',
      },
      '3',
    );
    const malRow = await adminDb.client.message.findFirstOrThrow({
      where: { tenantId: tenantAId, metaMessageId: malWamid },
    });
    expect(malRow.replyToMessageId).toBeNull();
    expect(malRow.replyToMetaMessageId).toBeNull();
  });
});
