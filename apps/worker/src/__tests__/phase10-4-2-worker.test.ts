import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { Redis } from 'ioredis';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CampaignMaterializationStatus,
  CampaignRecipientStatus,
  CampaignStatus,
  ConsentStatus,
  createDatabaseService,
  type DatabaseService,
  TemplateStatus,
  WabaStatus,
} from '@whatsapp-saas/database';
import { QUEUE_NAMES } from '@whatsapp-saas/shared-config';
import { createWorkerLogger } from '../logger.js';
import {
  buildWorkerCampaignDispatchJobId,
  processCampaignDispatchJob,
  registerCampaignDispatchWorker,
} from '../queues/campaign-dispatch.queue.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL']!;
const appUrl = process.env['APP_DATABASE_URL']!;
const redisUrl = process.env['REDIS_URL'] ?? 'redis://localhost:6379';

describe('Phase 10.4.2: Worker Campaign Dispatch Preparation (Non-Sending)', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  const logger = createWorkerLogger('silent');
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  let tenantAId = '';
  let tenantBId = '';
  let templateId = '';

  beforeAll(async () => {
    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl });
    await Promise.all([adminDb.connect(), appDb.connect()]);

    const plan = await adminDb.client.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    const [tA, tB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `WDisp A ${suffix}`, slug: `wdisp-a-${suffix}`, planId: plan.id },
      }),
      adminDb.client.tenant.create({
        data: { name: `WDisp B ${suffix}`, slug: `wdisp-b-${suffix}`, planId: plan.id },
      }),
    ]);
    tenantAId = tA.id;
    tenantBId = tB.id;
    createdTenantIds.push(tenantAId, tenantBId);

    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenantAId,
        metaWabaId: `waba-wdisp-${suffix}`,
        displayName: 'WDisp WABA',
        status: WabaStatus.CONNECTED,
      },
    });
    const tpl = await adminDb.client.messageTemplate.create({
      data: {
        tenantId: tenantAId,
        wabaId: waba.id,
        name: `tpl_wdisp_${suffix}`,
        language: 'en_US',
        category: 'MARKETING',
        status: TemplateStatus.APPROVED,
        componentsJson: [{ type: 'BODY', text: 'Hello' }],
      },
    });
    templateId = tpl.id;
  });

  afterAll(async () => {
    await adminDb.client.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
    await Promise.all([adminDb.disconnect(), appDb.disconnect()]);
  });

  it('prepares multi-batch recipients without creating Messages, enforces live consent, fencing, crash recovery, and tenant isolation', async () => {
    const contacts = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        adminDb.client.contact.create({
          data: {
            tenantId: tenantAId,
            phoneE164: `+91987100${String(i).padStart(4, '0')}`,
            name: `Prep User ${i}`,
            consentStatus:
              i === 0
                ? ConsentStatus.OPTED_OUT
                : i === 1
                  ? ConsentStatus.UNKNOWN
                  : ConsentStatus.OPTED_IN,
            deletedAt: i === 2 ? new Date() : null,
          },
        }),
      ),
    );

    const camp = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `MultiBatch Prep ${suffix}`,
        status: CampaignStatus.QUEUED,
        templateId,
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
        snapshotJson: { version: 1, contactId: c.id, phoneE164: c.phoneE164 },
      })),
    });

    const msgCountBefore = await adminDb.client.message.count({ where: { tenantId: tenantAId } });
    const continuationMock = vi.fn().mockResolvedValue(undefined);

    // 1. Batch 1 (10 rows) -> prepared_more + continuation enqueue
    const res1 = await processCampaignDispatchJob(
      appDb,
      { campaignId: camp.id, tenantId: tenantAId, dispatchGeneration: 1, batchSize: 10 },
      logger,
      { enqueue: continuationMock },
    );
    expect(res1.outcome).toBe('prepared_more');
    expect(res1.preparedCount + res1.skippedCount).toBe(10);
    expect(continuationMock).toHaveBeenCalledTimes(1);
    const nextCursor = continuationMock.mock.calls[0]![0].cursorId as string;

    // 2. Stale generation rejected without mutating state
    const staleGenRes = await processCampaignDispatchJob(
      appDb,
      {
        campaignId: camp.id,
        tenantId: tenantAId,
        dispatchGeneration: 0,
        cursorId: nextCursor,
        batchSize: 10,
      },
      logger,
    );
    expect(staleGenRes.outcome).toBe('stale_generation');

    // 3. Cross-tenant job payload rejected safely
    const crossTenantRes = await processCampaignDispatchJob(
      appDb,
      { campaignId: camp.id, tenantId: tenantBId, dispatchGeneration: 1, batchSize: 10 },
      logger,
    );
    expect(crossTenantRes.outcome).toBe('not_found');

    // 4. Crash before batch 2 write rolls back cleanly; retry completes preparation
    await expect(
      processCampaignDispatchJob(
        appDb,
        {
          campaignId: camp.id,
          tenantId: tenantAId,
          dispatchGeneration: 1,
          cursorId: nextCursor,
          batchSize: 10,
        },
        logger,
        undefined,
        {
          onBeforeBatchWrite: () => {
            throw new Error('Simulated DB crash mid-batch');
          },
        },
      ),
    ).rejects.toThrow('Simulated DB crash mid-batch');

    // Clear lease as expired recovery would, then complete batch 2
    await adminDb.client.campaign.update({
      where: { id: camp.id },
      data: { dispatchOwnerId: null, dispatchLeaseExpiresAt: null },
    });

    const res2 = await processCampaignDispatchJob(
      appDb,
      {
        campaignId: camp.id,
        tenantId: tenantAId,
        dispatchGeneration: 1,
        cursorId: nextCursor,
        batchSize: 10,
      },
      logger,
    );
    expect(res2.outcome).toBe('preparation_completed');
    expect(res2.preparedCount + res2.skippedCount).toBe(5);

    // 5. Verify final DB state: 12 QUEUED (messageId=NULL), 3 SKIPPED, Campaign stays RUNNING (NOT COMPLETED!), 0 Messages
    const [queuedRows, skippedRows, campAfter] = await Promise.all([
      adminDb.client.campaignRecipient.findMany({
        where: { campaignId: camp.id, status: CampaignRecipientStatus.QUEUED },
      }),
      adminDb.client.campaignRecipient.findMany({
        where: { campaignId: camp.id, status: CampaignRecipientStatus.SKIPPED },
      }),
      adminDb.client.campaign.findUniqueOrThrow({ where: { id: camp.id } }),
    ]);
    expect(queuedRows).toHaveLength(12);
    expect(queuedRows.every((r) => r.messageId === null && r.queuedAt !== null)).toBe(true);
    expect(skippedRows).toHaveLength(3);
    expect(campAfter.status).toBe(CampaignStatus.RUNNING);
    expect(campAfter.dispatchPreparedAt).not.toBeNull();
    expect(await adminDb.client.message.count({ where: { tenantId: tenantAId } })).toBe(
      msgCountBefore,
    );
  });

  it('executes real BullMQ initial + continuation jobs with removeOnComplete retention without jobId collisions', async () => {
    const queueName = `test-camp-disp-${suffix}`;
    const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const queue = new Queue(queueName, {
      connection: redis as unknown as ConnectionOptions,
      defaultJobOptions: { removeOnComplete: { count: 1000 } },
    });

    const processed: string[] = [];
    const worker = new Worker(
      queueName,
      async (job) => {
        processed.push(job.id ?? 'unknown');
        if (!job.data.cursorId) {
          const contId = buildWorkerCampaignDispatchJobId(
            job.data.campaignId,
            job.data.dispatchGeneration,
            'cursor-1',
          );
          await queue.add(
            'dispatch-campaign',
            { ...job.data, cursorId: 'cursor-1' },
            { jobId: contId },
          );
        }
      },
      { connection: redis as unknown as ConnectionOptions },
    );

    try {
      await Promise.all([queue.waitUntilReady(), worker.waitUntilReady()]);

      const initId = buildWorkerCampaignDispatchJobId('camp-bull', 1, null);
      await queue.add(
        'dispatch-campaign',
        { campaignId: 'camp-bull', tenantId: tenantAId, dispatchGeneration: 1 },
        { jobId: initId },
      );

      await new Promise<void>((resolveWait) => {
        const check = setInterval(() => {
          if (processed.length >= 2) {
            clearInterval(check);
            resolveWait();
          }
        }, 25);
        setTimeout(() => {
          clearInterval(check);
          resolveWait();
        }, 10_000);
      });

      expect(processed).toEqual([
        'camp-dispatch-camp-bull-gen-1-start',
        'camp-dispatch-camp-bull-gen-1-after-cursor-1',
      ]);
    } finally {
      await worker.close();
      await queue.obliterate({ force: true });
      await queue.close();
      await redis.quit();
    }
  }, 15_000);

  it('F3-C: serializes concurrent worker claims and prevents stale ownership from committing', async () => {
    const contacts = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        adminDb.client.contact.create({
          data: {
            tenantId: tenantAId,
            phoneE164: `+91987200${String(i).padStart(4, '0')}`,
            name: `Conc User ${i}`,
            consentStatus: ConsentStatus.OPTED_IN,
          },
        }),
      ),
    );
    const camp = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `Conc Claim ${suffix}`,
        status: CampaignStatus.QUEUED,
        templateId,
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
        snapshotJson: { version: 1, contactId: c.id, phoneE164: c.phoneE164 },
      })),
    });

    // Two workers race to claim the same campaign concurrently
    const [w1, w2] = await Promise.all([
      processCampaignDispatchJob(
        appDb,
        { campaignId: camp.id, tenantId: tenantAId, dispatchGeneration: 1, batchSize: 10 },
        logger,
      ),
      processCampaignDispatchJob(
        appDb,
        { campaignId: camp.id, tenantId: tenantAId, dispatchGeneration: 1, batchSize: 10 },
        logger,
      ),
    ]);

    const outcomes = [w1.outcome, w2.outcome].sort();
    expect(outcomes).toEqual(['already_prepared', 'preparation_completed']);
    expect(w1.preparedCount + w2.preparedCount).toBe(5);

    // Verify active lease blocks a second worker (`lease_active`) and stale generation exits safely (`stale_generation`)
    const campLease = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `Active Lease ${suffix}`,
        status: CampaignStatus.RUNNING,
        templateId,
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        dispatchGeneration: 1,
        dispatchOwnerId: randomUUID(),
        dispatchLeaseExpiresAt: new Date(Date.now() + 30_000),
      },
    });
    await adminDb.client.campaignRecipient.create({
      data: {
        tenantId: tenantAId,
        campaignId: campLease.id,
        contactId: contacts[0]!.id,
        status: CampaignRecipientStatus.PENDING,
        snapshotVersion: 1,
        snapshotJson: { version: 1, contactId: contacts[0]!.id, phoneE164: contacts[0]!.phoneE164 },
      },
    });

    const activeLeaseRes = await processCampaignDispatchJob(
      appDb,
      { campaignId: campLease.id, tenantId: tenantAId, dispatchGeneration: 1, batchSize: 10 },
      logger,
    );
    expect(activeLeaseRes.outcome).toBe('lease_active');
    expect(activeLeaseRes.preparedCount).toBe(0);

    // Simulate expired lease recovered by bumping generation to 2; old gen-1 job exits with stale_generation
    await adminDb.client.campaign.update({
      where: { id: campLease.id },
      data: { dispatchGeneration: 2, dispatchOwnerId: null, dispatchLeaseExpiresAt: null },
    });

    const staleGenRes = await processCampaignDispatchJob(
      appDb,
      { campaignId: campLease.id, tenantId: tenantAId, dispatchGeneration: 1, batchSize: 10 },
      logger,
    );
    expect(staleGenRes.outcome).toBe('stale_generation');
    expect(staleGenRes.preparedCount).toBe(0);

    const recStillPending = await adminDb.client.campaignRecipient.findFirstOrThrow({
      where: { campaignId: campLease.id },
    });
    expect(recStillPending.status).toBe(CampaignRecipientStatus.PENDING);
  });

  it('F3-D: evaluates canonical ConsentRecord history (whatsapp_marketing, all, historical opt-out override, fallback, archived)', async () => {
    const now = Date.now();
    const [cMktIn, cAllIn, cHistOut, cUnknown, cArchived] = await Promise.all([
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919873000001',
          name: 'Mkt OptIn Record',
          consentStatus: ConsentStatus.OPTED_OUT, // overridden by newer ConsentRecord
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919873000002',
          name: 'All OptIn Record',
          consentStatus: ConsentStatus.UNKNOWN, // overridden by newer 'all' ConsentRecord
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919873000003',
          name: 'Historical OptOut Override',
          consentStatus: ConsentStatus.OPTED_IN, // overridden by newer OPTED_OUT ConsentRecord
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919873000004',
          name: 'Missing/Unknown Consent',
          consentStatus: ConsentStatus.UNKNOWN,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919873000005',
          name: 'Archived OptIn',
          consentStatus: ConsentStatus.OPTED_IN,
          deletedAt: new Date(),
        },
      }),
    ]);

    await adminDb.client.consentRecord.createMany({
      data: [
        {
          tenantId: tenantAId,
          contactId: cMktIn.id,
          purpose: 'whatsapp_marketing',
          status: ConsentStatus.OPTED_IN,
          source: 'manual',
          capturedAt: new Date(now - 1_000),
        },
        {
          tenantId: tenantAId,
          contactId: cAllIn.id,
          purpose: 'all',
          status: ConsentStatus.OPTED_IN,
          source: 'manual',
          capturedAt: new Date(now - 1_000),
        },
        {
          tenantId: tenantAId,
          contactId: cHistOut.id,
          purpose: 'whatsapp_marketing',
          status: ConsentStatus.OPTED_IN,
          source: 'manual',
          capturedAt: new Date(now - 5_000),
        },
        {
          tenantId: tenantAId,
          contactId: cHistOut.id,
          purpose: 'all',
          status: ConsentStatus.OPTED_OUT,
          source: 'manual',
          capturedAt: new Date(now - 500),
        },
      ],
    });

    const camp = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `ConsentHistory ${suffix}`,
        status: CampaignStatus.QUEUED,
        templateId,
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        dispatchGeneration: 1,
      },
    });

    await adminDb.client.campaignRecipient.createMany({
      data: [cMktIn, cAllIn, cHistOut, cUnknown, cArchived].map((c) => ({
        tenantId: tenantAId,
        campaignId: camp.id,
        contactId: c.id,
        status: CampaignRecipientStatus.PENDING,
        snapshotVersion: 1,
        snapshotJson: { version: 1, contactId: c.id, phoneE164: c.phoneE164 },
      })),
    });

    const res = await processCampaignDispatchJob(
      appDb,
      { campaignId: camp.id, tenantId: tenantAId, dispatchGeneration: 1, batchSize: 10 },
      logger,
    );
    expect(res.outcome).toBe('preparation_completed');
    expect(res.preparedCount).toBe(2);
    expect(res.skippedCount).toBe(3);

    const rows = await adminDb.client.campaignRecipient.findMany({
      where: { campaignId: camp.id },
    });
    const byContact = new Map(rows.map((r) => [r.contactId, r]));
    expect(byContact.get(cMktIn.id)?.status).toBe(CampaignRecipientStatus.QUEUED);
    expect(byContact.get(cAllIn.id)?.status).toBe(CampaignRecipientStatus.QUEUED);
    expect(byContact.get(cHistOut.id)?.status).toBe(CampaignRecipientStatus.SKIPPED);
    expect(byContact.get(cHistOut.id)?.errorCode).toBe('CONSENT_OPTED_OUT');
    expect(byContact.get(cUnknown.id)?.status).toBe(CampaignRecipientStatus.SKIPPED);
    expect(byContact.get(cUnknown.id)?.errorCode).toBe('CONSENT_UNKNOWN');
    expect(byContact.get(cArchived.id)?.status).toBe(CampaignRecipientStatus.SKIPPED);
    expect(byContact.get(cArchived.id)?.errorCode).toBe('ARCHIVED_CONTACT');
  });

  it('F3-E: executes real registerCampaignDispatchWorker end-to-end with multi-batch continuation and zero Messages', async () => {
    const contacts = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        adminDb.client.contact.create({
          data: {
            tenantId: tenantAId,
            phoneE164: `+91987400${String(i).padStart(4, '0')}`,
            name: `E2E BullMQ ${i}`,
            consentStatus: ConsentStatus.OPTED_IN,
          },
        }),
      ),
    );
    const camp = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `RealWorker E2E ${suffix}`,
        status: CampaignStatus.QUEUED,
        templateId,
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
        snapshotJson: { version: 1, contactId: c.id, phoneE164: c.phoneE164 },
      })),
    });

    const msgBefore = await adminDb.client.message.count({ where: { tenantId: tenantAId } });
    const redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const queue = new Queue(QUEUE_NAMES.CAMPAIGN_DISPATCH, {
      connection: redis as unknown as ConnectionOptions,
    });
    const outboundQueue = new Queue(QUEUE_NAMES.OUTBOUND_MESSAGES, {
      connection: redis as unknown as ConnectionOptions,
    });
    const outboundBefore = await outboundQueue.getJobCountByTypes('waiting', 'active', 'delayed');

    const reg = registerCampaignDispatchWorker(
      redis as unknown as ConnectionOptions,
      appDb,
      2,
      logger,
    );

    try {
      await Promise.all([queue.waitUntilReady(), reg.worker.waitUntilReady()]);
      const initJobId = buildWorkerCampaignDispatchJobId(camp.id, 1, null);
      await queue.add(
        'dispatch-campaign',
        {
          campaignId: camp.id,
          tenantId: tenantAId,
          dispatchGeneration: 1,
          batchSize: 10,
          trigger: 'manual',
        },
        { jobId: initJobId },
      );

      let prepared = false;
      for (let i = 0; i < 60; i++) {
        const c = await adminDb.client.campaign.findUniqueOrThrow({ where: { id: camp.id } });
        if (c.dispatchPreparedAt !== null) {
          prepared = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(prepared).toBe(true);

      const campAfter = await adminDb.client.campaign.findUniqueOrThrow({ where: { id: camp.id } });
      expect(campAfter.status).toBe(CampaignStatus.RUNNING);
      expect(campAfter.dispatchPreparedAt).not.toBeNull();

      const queuedCount = await adminDb.client.campaignRecipient.count({
        where: { campaignId: camp.id, status: CampaignRecipientStatus.QUEUED, messageId: null },
      });
      expect(queuedCount).toBe(12);
      expect(await adminDb.client.message.count({ where: { tenantId: tenantAId } })).toBe(
        msgBefore,
      );
      const outboundAfter = await outboundQueue.getJobCountByTypes('waiting', 'active', 'delayed');
      expect(outboundAfter).toBe(outboundBefore);
    } finally {
      await reg.worker.close();
      await reg.closeQueue();
      await queue.close();
      await outboundQueue.close();
      await redis.quit();
    }
  }, 15_000);
});
