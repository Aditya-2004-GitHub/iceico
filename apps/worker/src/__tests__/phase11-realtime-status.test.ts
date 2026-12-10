import { describe, expect, it, vi } from 'vitest';
import { MessageStatus, type DatabaseService } from '@whatsapp-saas/database';
import { processOutboundMessageJob } from '../queues/outbound-message.queue.js';
import type { WorkerLogger } from '../logger.js';
import type { WorkerMetaSender } from '../meta/meta-sender.js';
import type { WorkerRealtimePublisher } from '../realtime/outbox-publisher.js';

function createMockLogger(): WorkerLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  } as unknown as WorkerLogger;
}

describe('Phase 11: Worker Real-Time Message Status Events', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const messageId = '22222222-2222-4222-8222-222222222222';
  const conversationId = '33333333-3333-4333-8333-333333333333';

  it('emits PROCESSING then SENT after DB transactions commit', async () => {
    const published: Array<{ eventType: string; status: string }> = [];
    const realtimePublisher: WorkerRealtimePublisher = {
      publishOutboxEvents: vi.fn(async (_tid, events) => {
        for (const e of events) {
          const payload = e.payloadJson as Record<string, unknown>;
          published.push({ eventType: e.eventType, status: String(payload['status']) });
        }
      }),
    };

    const tx = {
      message: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: messageId,
          tenantId,
          conversationId,
          status: MessageStatus.PROCESSING,
          type: 'TEXT',
          purpose: 'whatsapp_service',
          attemptCount: 1,
          payloadJson: { body: 'Hello' },
          contact: {
            id: 'c-1',
            phoneE164: '+919876543210',
            deletedAt: null,
            consentStatus: 'OPTED_IN',
            consentRecords: [],
          },
          phoneNumber: { id: 'pn-1', metaPhoneNumberId: '123456', status: 'CONNECTED' },
          waba: { id: 'w-1', metaWabaId: '654321', credentialRef: 'enc', status: 'CONNECTED' },
        }),
        update: vi.fn().mockResolvedValue({
          id: messageId,
          conversationId,
          status: MessageStatus.SENT,
          sentAt: new Date('2026-12-08T11:00:00.000Z'),
          updatedAt: new Date('2026-12-08T11:00:00.000Z'),
          metaMessageId: 'wamid.123',
        }),
      },
      messageEvent: { create: vi.fn().mockResolvedValue({ id: 'me-1' }) },
      campaignRecipient: {
        findFirst: vi.fn().mockResolvedValue(null),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      outboxEvent: {
        create: vi.fn(async ({ data }) => ({
          id: data.id,
          tenantId: data.tenantId,
          eventType: data.eventType,
          aggregateId: data.aggregateId,
          payloadJson: data.payloadJson,
          createdAt: new Date(),
        })),
      },
    };

    const db = {
      withTenantContext: vi.fn(async (_tid: string, fn: (t: typeof tx) => Promise<unknown>) =>
        fn(tx),
      ),
    } as unknown as DatabaseService;

    const sender: WorkerMetaSender = {
      sendTextMessage: vi.fn().mockResolvedValue({ messageId: 'wamid.123' }),
    } as unknown as WorkerMetaSender;

    const result = await processOutboundMessageJob(
      db,
      {
        messageId,
        tenantId,
        purpose: 'whatsapp_service',
      },
      sender,
      {
        nodeEnv: 'test',
        encryptionSecret: 'secret-value-for-unit-test-only',
        testAccessToken: 'test-token',
        testWabaId: '654321',
        maxAttempts: 3,
      },
      createMockLogger(),
      undefined,
      realtimePublisher,
    );

    expect(result.outcome).toBe('sent');
    expect(published).toEqual([
      { eventType: 'message.status.updated', status: 'PROCESSING' },
      { eventType: 'message.status.updated', status: 'SENT' },
    ]);
  });

  it('emits FAILED with failure info on permanent failure', async () => {
    const published: Array<Record<string, unknown>> = [];
    const realtimePublisher: WorkerRealtimePublisher = {
      publishOutboxEvents: vi.fn(async (_tid, events) => {
        for (const e of events) {
          published.push(e.payloadJson as Record<string, unknown>);
        }
      }),
    };

    const tx = {
      message: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: messageId,
          tenantId,
          conversationId,
          status: MessageStatus.PROCESSING,
          type: 'TEXT',
          purpose: 'whatsapp_service',
          attemptCount: 1,
          payloadJson: { body: 'Hello' },
          contact: {
            id: 'c-1',
            phoneE164: '+919876543210',
            deletedAt: null,
            consentStatus: 'OPTED_IN',
            consentRecords: [],
          },
          phoneNumber: { id: 'pn-1', metaPhoneNumberId: '123456', status: 'CONNECTED' },
          waba: { id: 'w-1', metaWabaId: '654321', credentialRef: null, status: 'CONNECTED' },
        }),
        update: vi.fn().mockResolvedValue({
          id: messageId,
          conversationId,
          status: MessageStatus.FAILED,
          failedAt: new Date('2026-12-08T11:00:01.000Z'),
          failureCode: 'MISSING_WABA_CREDENTIAL',
          failureMessage: 'WhatsApp Business Account credentials are not configured',
        }),
      },
      messageEvent: { create: vi.fn().mockResolvedValue({ id: 'me-1' }) },
      campaignRecipient: {
        findFirst: vi.fn().mockResolvedValue(null),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      outboxEvent: {
        create: vi.fn(async ({ data }) => ({
          id: data.id,
          tenantId: data.tenantId,
          eventType: data.eventType,
          aggregateId: data.aggregateId,
          payloadJson: data.payloadJson,
          createdAt: new Date(),
        })),
      },
    };

    const db = {
      withTenantContext: vi.fn(async (_tid: string, fn: (t: typeof tx) => Promise<unknown>) =>
        fn(tx),
      ),
    } as unknown as DatabaseService;

    const sender = { sendTextMessage: vi.fn() } as unknown as WorkerMetaSender;

    await expect(
      processOutboundMessageJob(
        db,
        {
          messageId,
          tenantId,
          purpose: 'whatsapp_service',
        },
        sender,
        {
          nodeEnv: 'test',
          encryptionSecret: 'secret-value-for-unit-test-only',
          maxAttempts: 3,
        },
        createMockLogger(),
        undefined,
        realtimePublisher,
      ),
    ).rejects.toThrow('WABA credential unavailable');

    expect(published).toHaveLength(2);
    expect(published[1]?.['status']).toBe('FAILED');
    expect(published[1]?.['failureCode']).toBe('MISSING_WABA_CREDENTIAL');
  });
});
