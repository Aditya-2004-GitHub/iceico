import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { UnrecoverableError } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabaseService,
  type DatabaseService,
  WebhookEventStatus,
} from '@whatsapp-saas/database';
import { parseWorkerEnv } from '../config/env.js';
import { createWorkerLogger } from '../logger.js';
import { processMetaWebhookJob } from '../queues/meta-webhook.queue.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

describe('Worker Foundation & Meta Webhook Processing', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  const logger = createWorkerLogger('silent');

  beforeAll(async () => {
    if (!adminUrl || !appUrl) {
      throw new Error('DATABASE_URL and APP_DATABASE_URL are required for worker tests');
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
      await adminDb.client.tenant.deleteMany({
        where: { id: { in: createdTenantIds } },
      });
    }
    await Promise.all([appDb.disconnect(), adminDb.disconnect()]);
  });

  it('parses valid worker environment configuration', () => {
    const env = parseWorkerEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      REDIS_URL: 'redis://localhost:6379',
      APP_DATABASE_URL: 'postgresql://app_user:test@localhost:5433/test',
      WORKER_CONCURRENCY: '4',
      WORKER_SHUTDOWN_TIMEOUT_MS: '5000',
    });

    expect(env.REDIS_URL).toBe('redis://localhost:6379');
    expect(env.APP_DATABASE_URL).toBe('postgresql://app_user:test@localhost:5433/test');
    expect(env.WORKER_CONCURRENCY).toBe(4);
    expect(env.WORKER_SHUTDOWN_TIMEOUT_MS).toBe(5000);
  });

  it('fails fast when REDIS_URL or APP_DATABASE_URL is missing', () => {
    expect(() =>
      parseWorkerEnv({
        NODE_ENV: 'test',
        APP_DATABASE_URL: 'postgresql://app_user:test@localhost:5433/test',
      }),
    ).toThrow('Invalid worker environment configuration');

    expect(() =>
      parseWorkerEnv({
        NODE_ENV: 'test',
        REDIS_URL: 'redis://localhost:6379',
      }),
    ).toThrow('Invalid worker environment configuration');
  });

  it('processes message & status jobs idempotently, retries transient errors, dead-letters invalid payloads, and enforces tenant isolation', async () => {
    const [tenantA, tenantB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `Worker Tenant A ${suffix}`, slug: `worker-a-${suffix}` },
      }),
      adminDb.client.tenant.create({
        data: { name: `Worker Tenant B ${suffix}`, slug: `worker-b-${suffix}` },
      }),
    ]);
    createdTenantIds.push(tenantA.id, tenantB.id);

    const [msgEvent, statusEvent, badEvent] = await Promise.all([
      adminDb.client.webhookEvent.create({
        data: {
          tenantId: tenantA.id,
          provider: 'meta',
          eventKey: `w_msg_${suffix}`,
          eventType: 'message',
          status: WebhookEventStatus.PENDING,
          payloadJson: { kind: 'message', message: { id: 'm1', type: 'text' } },
        },
      }),
      adminDb.client.webhookEvent.create({
        data: {
          tenantId: tenantA.id,
          provider: 'meta',
          eventKey: `w_status_${suffix}`,
          eventType: 'status',
          status: WebhookEventStatus.PENDING,
          payloadJson: { kind: 'status', status: { id: 'm1', status: 'delivered' } },
        },
      }),
      adminDb.client.webhookEvent.create({
        data: {
          tenantId: tenantA.id,
          provider: 'meta',
          eventKey: `w_bad_${suffix}`,
          eventType: 'message',
          status: WebhookEventStatus.PENDING,
          payloadJson: { broken: true },
        },
      }),
    ]);

    // 1. Cross-tenant job attempt is blocked by RLS and skipped idempotently
    const crossTenant = await processMetaWebhookJob(
      appDb,
      { webhookEventId: msgEvent.id, tenantId: tenantB.id, provider: 'meta', eventType: 'message' },
      logger,
    );
    expect(crossTenant.outcome).toBe('skipped_idempotent');

    // 2. Transient failure marks FAILED with sanitized error, then retry succeeds
    await expect(
      processMetaWebhookJob(
        appDb,
        {
          webhookEventId: msgEvent.id,
          tenantId: tenantA.id,
          provider: 'meta',
          eventType: 'message',
        },
        logger,
        {
          maxAttempts: 3,
          hooks: {
            onMessage: async () => {
              throw new Error('Transient error with Bearer secret_abc_123');
            },
          },
        },
      ),
    ).rejects.toThrow('Transient error');

    const failedRow = await adminDb.client.webhookEvent.findUniqueOrThrow({
      where: { id: msgEvent.id },
    });
    expect(failedRow.status).toBe(WebhookEventStatus.FAILED);
    expect(failedRow.attemptCount).toBe(1);
    expect(failedRow.lastError).not.toContain('secret_abc_123');
    expect(failedRow.lastError).toContain('Bearer [REDACTED]');

    // Retry succeeds -> PROCESSED
    const retryOk = await processMetaWebhookJob(
      appDb,
      { webhookEventId: msgEvent.id, tenantId: tenantA.id, provider: 'meta', eventType: 'message' },
      logger,
    );
    expect(retryOk.outcome).toBe('processed_message');

    // Duplicate job execution -> skipped idempotently
    const dupOk = await processMetaWebhookJob(
      appDb,
      { webhookEventId: msgEvent.id, tenantId: tenantA.id, provider: 'meta', eventType: 'message' },
      logger,
    );
    expect(dupOk.outcome).toBe('skipped_idempotent');

    // 3. Status event processed
    const statusOk = await processMetaWebhookJob(
      appDb,
      {
        webhookEventId: statusEvent.id,
        tenantId: tenantA.id,
        provider: 'meta',
        eventType: 'status',
      },
      logger,
    );
    expect(statusOk.outcome).toBe('processed_status');

    // 4. Permanently invalid payload -> DEAD_LETTER + UnrecoverableError
    await expect(
      processMetaWebhookJob(
        appDb,
        {
          webhookEventId: badEvent.id,
          tenantId: tenantA.id,
          provider: 'meta',
          eventType: 'message',
        },
        logger,
      ),
    ).rejects.toThrow(UnrecoverableError);

    const deadRow = await adminDb.client.webhookEvent.findUniqueOrThrow({
      where: { id: badEvent.id },
    });
    expect(deadRow.status).toBe(WebhookEventStatus.DEAD_LETTER);
  });

  it('prevents simultaneous processing on concurrent job claims and dead-letters exhausted attempts', async () => {
    const tenant = await adminDb.client.tenant.create({
      data: { name: `Worker Concurrency ${suffix}`, slug: `worker-conc-${suffix}` },
    });
    createdTenantIds.push(tenant.id);

    const [concurrentEv, exhaustedEv] = await Promise.all([
      adminDb.client.webhookEvent.create({
        data: {
          tenantId: tenant.id,
          provider: 'meta',
          eventKey: `w_conc_${suffix}`,
          eventType: 'message',
          status: WebhookEventStatus.PENDING,
          payloadJson: { kind: 'message', message: { id: 'mc1', type: 'text' } },
        },
      }),
      adminDb.client.webhookEvent.create({
        data: {
          tenantId: tenant.id,
          provider: 'meta',
          eventKey: `w_exhaust_${suffix}`,
          eventType: 'message',
          status: WebhookEventStatus.FAILED,
          attemptCount: 4,
          payloadJson: { kind: 'message', message: { id: 'me1', type: 'text' } },
        },
      }),
    ]);

    const [r1, r2] = await Promise.all([
      processMetaWebhookJob(
        appDb,
        {
          webhookEventId: concurrentEv.id,
          tenantId: tenant.id,
          provider: 'meta',
          eventType: 'message',
        },
        logger,
        {
          hooks: {
            onMessage: async () => {
              await new Promise((r) => setTimeout(r, 50));
            },
          },
        },
      ),
      processMetaWebhookJob(
        appDb,
        {
          webhookEventId: concurrentEv.id,
          tenantId: tenant.id,
          provider: 'meta',
          eventType: 'message',
        },
        logger,
      ),
    ]);

    expect([r1.outcome, r2.outcome].sort()).toEqual(['processed_message', 'skipped_idempotent']);
    const concRow = await adminDb.client.webhookEvent.findUniqueOrThrow({
      where: { id: concurrentEv.id },
    });
    expect(concRow.attemptCount).toBe(1);
    expect(concRow.processingStartedAt).toBeNull();

    await expect(
      processMetaWebhookJob(
        appDb,
        {
          webhookEventId: exhaustedEv.id,
          tenantId: tenant.id,
          provider: 'meta',
          eventType: 'message',
        },
        logger,
        {
          maxAttempts: 5,
          hooks: {
            onMessage: async () => {
              throw new Error('Persistent downstream failure');
            },
          },
        },
      ),
    ).rejects.toThrow('Persistent downstream failure');

    const exRow = await adminDb.client.webhookEvent.findUniqueOrThrow({
      where: { id: exhaustedEv.id },
    });
    expect(exRow.status).toBe(WebhookEventStatus.DEAD_LETTER);
    expect(exRow.attemptCount).toBe(5);
    expect(exRow.processingStartedAt).toBeNull();
  });
});
