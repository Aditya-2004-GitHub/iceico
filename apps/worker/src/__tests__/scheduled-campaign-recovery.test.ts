import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CampaignMaterializationStatus,
  CampaignRecipientStatus,
  CampaignStatus,
  ConsentStatus,
  createDatabaseService,
  type DatabaseService,
  PhoneNumberStatus,
  TemplateStatus,
  WabaStatus,
} from '@whatsapp-saas/database';
import type { CampaignDispatchJobPayload } from '@whatsapp-saas/shared-types';
import { createWorkerLogger } from '../logger.js';
import {
  buildWorkerCampaignDispatchJobId,
  processCampaignDispatchJob,
  recoverTenantCampaignDispatches,
  runCampaignDispatchRecoverySweep,
} from '../queues/campaign-dispatch.queue.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL']!;
const appUrl = process.env['APP_DATABASE_URL']!;
const redisUrl = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';

describe('Scheduled Campaign Dispatch Recovery', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let redis: Redis;
  const logger = createWorkerLogger('silent');
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  let tenantId = '';
  let wabaId = '';
  let approvedTemplateId = '';
  let draftTemplateId = '';
  let optedInContactId = '';
  let optedOutContactId = '';

  beforeAll(async () => {
    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl });
    redis = new Redis(redisUrl, { maxRetriesPerRequest: null, lazyConnect: true });
    await Promise.all([adminDb.connect(), appDb.connect(), redis.connect()]);

    const plan = await adminDb.client.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    const tenant = await adminDb.client.tenant.create({
      data: { name: `SchedRec ${suffix}`, slug: `sched-rec-${suffix}`, planId: plan.id },
    });
    tenantId = tenant.id;
    createdTenantIds.push(tenantId);

    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId,
        metaWabaId: `waba-sched-${suffix}`,
        displayName: 'Sched WABA',
        status: WabaStatus.CONNECTED,
        credentialRef: 'enc:v1:stub',
      },
    });
    wabaId = waba.id;

    await adminDb.client.phoneNumber.create({
      data: {
        tenantId,
        wabaId,
        metaPhoneNumberId: `pn-sched-${suffix}`,
        displayPhoneNumber: '+15550001234',
        status: PhoneNumberStatus.CONNECTED,
      },
    });

    const approvedTpl = await adminDb.client.messageTemplate.create({
      data: {
        tenantId,
        wabaId,
        metaTemplateId: `tpl-app-${suffix}`,
        name: `sched_ok_${suffix}`,
        language: 'en',
        category: 'MARKETING',
        status: TemplateStatus.APPROVED,
        componentsJson: [{ type: 'BODY', text: 'Hello {{1}}' }],
      },
    });
    approvedTemplateId = approvedTpl.id;

    const draftTpl = await adminDb.client.messageTemplate.create({
      data: {
        tenantId,
        wabaId,
        metaTemplateId: `tpl-draft-${suffix}`,
        name: `sched_draft_${suffix}`,
        language: 'en',
        category: 'MARKETING',
        status: TemplateStatus.PENDING,
        componentsJson: [{ type: 'BODY', text: 'Draft body' }],
      },
    });
    draftTemplateId = draftTpl.id;

    const cIn = await adminDb.client.contact.create({
      data: {
        tenantId,
        phoneE164: `+1555100${Math.floor(1000 + Math.random() * 8999)}`,
        name: 'Opted In User',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    optedInContactId = cIn.id;

    const cOut = await adminDb.client.contact.create({
      data: {
        tenantId,
        phoneE164: `+1555200${Math.floor(1000 + Math.random() * 8999)}`,
        name: 'Opted Out User',
        consentStatus: ConsentStatus.OPTED_OUT,
      },
    });
    optedOutContactId = cOut.id;

    await adminDb.client.consentRecord.createMany({
      data: [
        {
          tenantId,
          contactId: optedInContactId,
          status: ConsentStatus.OPTED_IN,
          purpose: 'whatsapp_marketing',
          source: 'test',
        },
        {
          tenantId,
          contactId: optedOutContactId,
          status: ConsentStatus.OPTED_OUT,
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
    await redis.quit().catch(() => {
      redis.disconnect();
    });
    await Promise.all([adminDb.disconnect(), appDb.disconnect()]);
  });

  async function createCampaignWithRecipients(overrides: {
    name: string;
    status: CampaignStatus;
    scheduledAt: Date | null;
    materializationStatus?: CampaignMaterializationStatus;
    templateId?: string | null;
    dispatchGeneration?: number;
    dispatchEnqueuedAt?: Date | null;
    dispatchOwnerId?: string | null;
    dispatchLeaseExpiresAt?: Date | null;
    configJson?: Record<string, unknown>;
  }) {
    const campaign = await adminDb.client.campaign.create({
      data: {
        tenantId,
        name: overrides.name,
        campaignType: 'SCHEDULED',
        status: overrides.status,
        materializationStatus:
          overrides.materializationStatus ?? CampaignMaterializationStatus.COMPLETED,
        templateId: overrides.templateId !== undefined ? overrides.templateId : approvedTemplateId,
        scheduledAt: overrides.scheduledAt,
        dispatchGeneration: overrides.dispatchGeneration ?? 0,
        dispatchEnqueuedAt: overrides.dispatchEnqueuedAt ?? null,
        dispatchOwnerId: overrides.dispatchOwnerId ?? null,
        dispatchLeaseExpiresAt: overrides.dispatchLeaseExpiresAt ?? null,
        configJson: (overrides.configJson ?? {
          templateVariables: { '1': 'snapshot.displayName' },
        }) as never,
      },
    });

    await adminDb.client.campaignRecipient.createMany({
      data: [
        {
          tenantId,
          campaignId: campaign.id,
          contactId: optedInContactId,
          status: CampaignRecipientStatus.PENDING,
          snapshotJson: { displayName: 'Opted In User', phoneE164: '+15551000001' },
        },
        {
          tenantId,
          campaignId: campaign.id,
          contactId: optedOutContactId,
          status: CampaignRecipientStatus.PENDING,
          snapshotJson: { displayName: 'Opted Out User', phoneE164: '+15552000002' },
        },
      ],
    });

    return campaign;
  }

  it('does not dispatch future SCHEDULED campaigns early, and dispatches once due while enforcing consent and recipient idempotency', async () => {
    const t0 = new Date('2026-12-14T06:45:00.000Z');
    const dueAt = new Date('2026-12-14T06:48:00.000Z');
    const camp = await createCampaignWithRecipients({
      name: `Future Due ${suffix}`,
      status: CampaignStatus.SCHEDULED,
      scheduledAt: dueAt,
    });

    const enqueued: Array<{ payload: CampaignDispatchJobPayload; jobId?: string }> = [];
    const dispatcher = {
      enqueue: vi.fn(async (payload: CampaignDispatchJobPayload, options?: { jobId?: string }) => {
        enqueued.push({ payload, jobId: options?.jobId });
      }),
    };

    // Before scheduledAt -> untouched
    const earlyRes = await recoverTenantCampaignDispatches(appDb, tenantId, dispatcher, logger, {
      now: t0,
    });
    expect(earlyRes.scheduledTriggered).toBe(0);
    expect(enqueued).toHaveLength(0);

    // At/after scheduledAt -> claimed and enqueued with generation 1
    const dueRes = await recoverTenantCampaignDispatches(appDb, tenantId, dispatcher, logger, {
      now: new Date('2026-12-14T06:48:05.000Z'),
    });
    expect(dueRes.scheduledTriggered).toBe(1);
    expect(dueRes.recovered).toBe(1);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.payload.dispatchGeneration).toBe(1);
    expect(enqueued[0]!.jobId).toBe(buildWorkerCampaignDispatchJobId(camp.id, 1));

    const updated = await adminDb.client.campaign.findUniqueOrThrow({ where: { id: camp.id } });
    expect(updated.status).toBe(CampaignStatus.QUEUED);
    expect(updated.dispatchGeneration).toBe(1);
    expect(updated.dispatchEnqueuedAt).not.toBeNull();

    // Repeated sweep does NOT re-enqueue or increment generation
    const repeatRes = await recoverTenantCampaignDispatches(appDb, tenantId, dispatcher, logger, {
      now: new Date('2026-12-14T06:48:20.000Z'),
    });
    expect(repeatRes.scheduledTriggered).toBe(0);
    expect(repeatRes.recovered).toBe(0);
    expect(enqueued).toHaveLength(1);

    // Execute worker dispatch pipeline -> prepares only opted-in contact, skips opted-out, idempotent on re-run
    const outboundEnqueued: string[] = [];
    await processCampaignDispatchJob(appDb, enqueued[0]!.payload, logger, undefined, undefined, {
      enqueue: async (p) => {
        outboundEnqueued.push(p.messageId);
      },
    });
    await processCampaignDispatchJob(
      appDb,
      { ...enqueued[0]!.payload, trigger: 'send_continuation' },
      logger,
      undefined,
      undefined,
      {
        enqueue: async (p) => {
          outboundEnqueued.push(p.messageId);
        },
      },
    );

    const messages = await adminDb.client.message.findMany({
      where: {
        tenantId,
        payloadJson: { path: ['campaignId'], equals: camp.id },
      },
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]!.contactId).toBe(optedInContactId);
    expect(outboundEnqueued).toHaveLength(1);
  });

  it('recovers crash after DB claim before enqueue and crash after enqueue before dispatchEnqueuedAt without incrementing generation', async () => {
    const past = new Date('2026-12-14T06:40:00.000Z');
    const camp = await createCampaignWithRecipients({
      name: `Crash Window ${suffix}`,
      status: CampaignStatus.SCHEDULED,
      scheduledAt: past,
    });

    const jobIds: string[] = [];
    // Simulate Redis unavailable during first post-commit enqueue
    const failingDispatcher = {
      enqueue: vi.fn(async () => {
        throw new Error('Redis down');
      }),
    };

    const res1 = await recoverTenantCampaignDispatches(appDb, tenantId, failingDispatcher, logger, {
      now: new Date('2026-12-14T06:45:00.000Z'),
    });
    expect(res1.scheduledTriggered).toBe(1);
    expect(res1.failed).toBe(1);

    const afterFail = await adminDb.client.campaign.findUniqueOrThrow({ where: { id: camp.id } });
    expect(afterFail.status).toBe(CampaignStatus.QUEUED);
    expect(afterFail.dispatchGeneration).toBe(1);
    expect(afterFail.dispatchEnqueuedAt).toBeNull();

    // Next sweep (e.g. after Redis/worker restart) recovers QUEUED with SAME generation 1 and deterministic jobId
    const okDispatcher = {
      enqueue: vi.fn(async (_p: CampaignDispatchJobPayload, opts?: { jobId?: string }) => {
        if (opts?.jobId) jobIds.push(opts.jobId);
      }),
    };
    const res2 = await recoverTenantCampaignDispatches(appDb, tenantId, okDispatcher, logger, {
      now: new Date('2026-12-14T06:45:15.000Z'),
    });
    expect(res2.scheduledTriggered).toBe(0);
    expect(res2.recovered).toBe(1);
    expect(jobIds).toEqual([buildWorkerCampaignDispatchJobId(camp.id, 1)]);

    const afterRecover = await adminDb.client.campaign.findUniqueOrThrow({
      where: { id: camp.id },
    });
    expect(afterRecover.dispatchGeneration).toBe(1);
    expect(afterRecover.dispatchEnqueuedAt).not.toBeNull();
  });

  it('prevents concurrent recovery workers from double-claiming and respects distributed Redis lock', async () => {
    const camp = await createCampaignWithRecipients({
      name: `Concurrent ${suffix}`,
      status: CampaignStatus.SCHEDULED,
      scheduledAt: new Date('2026-12-14T06:00:00.000Z'),
    });

    const dispatcher = { enqueue: vi.fn(async () => {}) };
    const [r1, r2] = await Promise.all([
      recoverTenantCampaignDispatches(appDb, tenantId, dispatcher, logger, {
        now: new Date('2026-12-14T06:50:00.000Z'),
      }),
      recoverTenantCampaignDispatches(appDb, tenantId, dispatcher, logger, {
        now: new Date('2026-12-14T06:50:00.000Z'),
      }),
    ]);

    expect(r1.scheduledTriggered + r2.scheduledTriggered).toBe(1);
    expect(dispatcher.enqueue).toHaveBeenCalledTimes(1);

    // Distributed Redis lock skips sweep when held by another worker
    const lockKey = `lock:test:campaign:${suffix}`;
    await redis.set(lockKey, 'other-worker', 'PX', 10_000);
    const skipped = await runCampaignDispatchRecoverySweep({
      db: appDb,
      redis,
      dispatcher,
      logger,
      lockKey,
      now: new Date('2026-12-14T06:50:00.000Z'),
    });
    expect(skipped.acquired).toBe(false);
    await redis.del(lockKey);
    await adminDb.client.campaign.update({
      where: { id: camp.id },
      data: { status: CampaignStatus.CANCELLED },
    });
  });

  it('skips CANCELLED and unmaterialized campaigns, and marks ineligible templates FAILED without sending', async () => {
    const past = new Date('2026-12-14T06:00:00.000Z');
    const cancelled = await createCampaignWithRecipients({
      name: `Cancelled ${suffix}`,
      status: CampaignStatus.CANCELLED,
      scheduledAt: past,
    });
    const unmaterialized = await createCampaignWithRecipients({
      name: `Not Mat ${suffix}`,
      status: CampaignStatus.SCHEDULED,
      scheduledAt: past,
      materializationStatus: CampaignMaterializationStatus.IN_PROGRESS,
    });
    const badTemplate = await createCampaignWithRecipients({
      name: `Bad Tpl ${suffix}`,
      status: CampaignStatus.SCHEDULED,
      scheduledAt: past,
      templateId: draftTemplateId,
    });

    const dispatcher = { enqueue: vi.fn(async () => {}) };
    const res = await recoverTenantCampaignDispatches(appDb, tenantId, dispatcher, logger, {
      now: new Date('2026-12-14T06:50:00.000Z'),
    });

    expect(res.scheduledTriggered).toBe(0);
    expect(res.scheduledFailed).toBe(1);
    expect(dispatcher.enqueue).not.toHaveBeenCalled();

    const cancelledRow = await adminDb.client.campaign.findUniqueOrThrow({
      where: { id: cancelled.id },
    });
    const unmatRow = await adminDb.client.campaign.findUniqueOrThrow({
      where: { id: unmaterialized.id },
    });
    const badTplRow = await adminDb.client.campaign.findUniqueOrThrow({
      where: { id: badTemplate.id },
    });
    expect(cancelledRow.status).toBe(CampaignStatus.CANCELLED);
    expect(unmatRow.status).toBe(CampaignStatus.SCHEDULED);
    expect(badTplRow.status).toBe(CampaignStatus.FAILED);
    expect(badTplRow.dispatchError).toContain('Approved WhatsApp template');
  });

  it('reclaims expired RUNNING leases without disturbing valid active RUNNING leases', async () => {
    const now = new Date('2026-12-14T06:55:00.000Z');
    const deadOwnerId = randomUUID();
    const liveOwnerId = randomUUID();
    const expiredRunning = await createCampaignWithRecipients({
      name: `Expired Lease ${suffix}`,
      status: CampaignStatus.RUNNING,
      scheduledAt: null,
      dispatchGeneration: 2,
      dispatchOwnerId: deadOwnerId,
      dispatchLeaseExpiresAt: new Date(now.getTime() - 10_000),
    });
    const activeRunning = await createCampaignWithRecipients({
      name: `Active Lease ${suffix}`,
      status: CampaignStatus.RUNNING,
      scheduledAt: null,
      dispatchGeneration: 3,
      dispatchOwnerId: liveOwnerId,
      dispatchLeaseExpiresAt: new Date(now.getTime() + 60_000),
    });

    const enqueuedIds: string[] = [];
    const dispatcher = {
      enqueue: vi.fn(async (p: CampaignDispatchJobPayload) => {
        enqueuedIds.push(`${p.campaignId}:${p.dispatchGeneration}`);
      }),
    };

    const res = await recoverTenantCampaignDispatches(appDb, tenantId, dispatcher, logger, { now });
    expect(res.staleReclaimed).toBe(1);
    expect(enqueuedIds).toEqual([`${expiredRunning.id}:3`]);

    const activeAfter = await adminDb.client.campaign.findUniqueOrThrow({
      where: { id: activeRunning.id },
    });
    expect(activeAfter.dispatchGeneration).toBe(3);
    expect(activeAfter.dispatchOwnerId).toBe(liveOwnerId);
  });
});
