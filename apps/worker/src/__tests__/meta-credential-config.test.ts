import { describe, expect, it, vi } from 'vitest';
import { MessageStatus, type DatabaseService } from '@whatsapp-saas/database';
import { parseWorkerEnv } from '../config/env.js';
import { processOutboundMessageJob } from '../queues/outbound-message.queue.js';
import type { WorkerLogger } from '../logger.js';
import type { WorkerMetaSender } from '../meta/meta-sender.js';

describe('Worker Meta Credential Configuration & Diagnostics', () => {
  it('loads META_APP_ID, META_TEST_WABA_ID, and META_TEST_ACCESS_TOKEN in parseWorkerEnv', () => {
    const env = parseWorkerEnv({
      NODE_ENV: 'development',
      REDIS_URL: 'redis://localhost:6379',
      APP_DATABASE_URL: 'postgresql://app_user:test@localhost:5433/test',
      META_APP_ID: '1194689442986808',
      META_TEST_WABA_ID: '1507095021560735',
      META_TEST_ACCESS_TOKEN: 'dummy-test-token-value',
      META_GRAPH_API_VERSION: 'v27.0',
    });

    expect(env.META_APP_ID).toBe('1194689442986808');
    expect(env.META_TEST_WABA_ID).toBe('1507095021560735');
    expect(env.META_TEST_ACCESS_TOKEN).toBe('dummy-test-token-value');
    expect(env.META_GRAPH_API_VERSION).toBe('v27.0');
  });

  it('logs metaAppId, configuredTestWabaId, wabaIdsMatch, and never logs the access token', async () => {
    const secretToken = 'EAAB_NEVER_LOG_THIS_SECRET_TOKEN_VALUE';
    const infoLogs: Array<Record<string, unknown>> = [];
    const logger = {
      info: vi.fn((obj: Record<string, unknown>) => infoLogs.push(obj)),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      child: vi.fn().mockReturnThis(),
    } as unknown as WorkerLogger;

    const tx = {
      message: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: 'msg-1',
          tenantId: 't-1',
          conversationId: 'conv-1',
          status: MessageStatus.PROCESSING,
          type: 'TEXT',
          purpose: 'whatsapp_service',
          attemptCount: 1,
          payloadJson: { body: 'Hi' },
          contact: {
            id: 'c-1',
            phoneE164: '+919561700261',
            deletedAt: null,
            consentStatus: 'OPTED_IN',
            consentRecords: [],
          },
          phoneNumber: { id: 'pn-1', metaPhoneNumberId: '1569742542889798', status: 'CONNECTED' },
          waba: {
            id: 'w-1',
            metaWabaId: '1507095021560735',
            credentialRef: 'enc:v1:stale',
            status: 'CONNECTED',
          },
        }),
        update: vi.fn().mockResolvedValue({
          id: 'msg-1',
          conversationId: 'conv-1',
          status: MessageStatus.SENT,
          sentAt: new Date(),
          updatedAt: new Date(),
          metaMessageId: 'wamid.1',
        }),
      },
      messageEvent: { create: vi.fn().mockResolvedValue({ id: 'me-1' }) },
      campaignRecipient: { findFirst: vi.fn().mockResolvedValue(null) },
      outboxEvent: { create: vi.fn().mockResolvedValue({ id: 'ob-1' }) },
    };

    const db = {
      withTenantContext: vi.fn(async (_tid: string, fn: (t: typeof tx) => Promise<unknown>) =>
        fn(tx),
      ),
    } as unknown as DatabaseService;

    const sender = {
      sendTextMessage: vi.fn().mockResolvedValue({ messageId: 'wamid.1' }),
    } as unknown as WorkerMetaSender;

    await processOutboundMessageJob(
      db,
      { messageId: 'msg-1', tenantId: 't-1', purpose: 'whatsapp_service' },
      sender,
      {
        nodeEnv: 'development',
        metaAppId: '1194689442986808',
        encryptionSecret: 'secret-value-for-unit-test-only',
        testAccessToken: secretToken,
        testWabaId: '1507095021560735',
      },
      logger,
    );

    const credLog = infoLogs.find((l) => l['credentialSource'] === 'dev_test_env_override');
    expect(credLog).toBeDefined();
    expect(credLog?.['metaAppId']).toBe('1194689442986808');
    expect(credLog?.['configuredTestWabaId']).toBe('1507095021560735');
    expect(credLog?.['wabaIdsMatch']).toBe(true);
    expect(JSON.stringify(infoLogs)).not.toContain(secretToken);
    expect(sender.sendTextMessage).toHaveBeenCalledWith(
      expect.objectContaining({ accessToken: secretToken }),
    );
  });
});
