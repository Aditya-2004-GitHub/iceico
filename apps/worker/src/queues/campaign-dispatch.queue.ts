import { randomUUID } from 'node:crypto';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import {
  CampaignMaterializationStatus,
  CampaignRecipientStatus,
  CampaignStatus,
  ConsentStatus,
  type DatabaseService,
} from '@whatsapp-saas/database';
import { QUEUE_NAMES } from '@whatsapp-saas/shared-config';
import type { CampaignDispatchJobPayload } from '@whatsapp-saas/shared-types';
import {
  CONSENT_RECORD_ORDER_BY,
  MARKETING_CONSENT_PURPOSES,
  resolveEffectiveMarketingConsent,
} from '@whatsapp-saas/shared-utils';
import type { WorkerLogger } from '../logger.js';
import { runWithWorkerTenantContext } from './bootstrap.queue.js';

export type CampaignDispatchOutcome =
  | 'prepared_more'
  | 'preparation_completed'
  | 'already_prepared'
  | 'stale_generation'
  | 'lease_active'
  | 'ownership_lost'
  | 'ineligible_status'
  | 'not_materialized'
  | 'not_found';

export interface CampaignDispatchHooks {
  leaseDurationMs?: number;
  onBeforeBatchWrite?: () => Promise<void> | void;
  onBeforeContinuationEnqueue?: () => Promise<void> | void;
}

export interface CampaignContinuationDispatcher {
  enqueue: (payload: CampaignDispatchJobPayload, options?: { jobId?: string }) => Promise<void>;
}

export function buildWorkerCampaignDispatchJobId(
  campaignId: string,
  dispatchGeneration: number,
  cursorId?: string | null,
): string {
  const suffix = cursorId ? `after-${cursorId}` : 'start';
  return `camp-dispatch-${campaignId}-gen-${dispatchGeneration}-${suffix}`;
}

export async function processCampaignDispatchJob(
  db: DatabaseService,
  jobData: CampaignDispatchJobPayload,
  logger: WorkerLogger,
  continuationDispatcher?: CampaignContinuationDispatcher,
  hooks?: CampaignDispatchHooks,
): Promise<{
  outcome: CampaignDispatchOutcome;
  preparedCount: number;
  skippedCount: number;
  nextCursorId: string | null;
}> {
  const leaseDurationMs = hooks?.leaseDurationMs ?? 30_000;
  const batchSize = Math.min(500, Math.max(10, jobData.batchSize ?? 100));
  const ownerId = randomUUID();

  const claimResult = await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        status: CampaignStatus;
        materialization_status: CampaignMaterializationStatus;
        dispatch_owner_id: string | null;
        dispatch_generation: number;
        dispatch_lease_expires_at: Date | null;
        dispatch_prepared_at: Date | null;
        started_at: Date | null;
      }>
    >`
      SELECT id, status, materialization_status, dispatch_owner_id, dispatch_generation,
             dispatch_lease_expires_at, dispatch_prepared_at, started_at
      FROM campaigns
      WHERE id = ${jobData.campaignId}::uuid AND tenant_id = ${jobData.tenantId}::uuid
      FOR UPDATE
    `;
    const locked = rows[0];
    if (!locked) {
      return { ok: false as const, outcome: 'not_found' as const };
    }
    if (locked.status !== CampaignStatus.QUEUED && locked.status !== CampaignStatus.RUNNING) {
      return { ok: false as const, outcome: 'ineligible_status' as const };
    }
    if (locked.materialization_status !== CampaignMaterializationStatus.COMPLETED) {
      return { ok: false as const, outcome: 'not_materialized' as const };
    }
    if (locked.dispatch_prepared_at !== null) {
      return { ok: false as const, outcome: 'already_prepared' as const };
    }
    if (locked.dispatch_generation !== jobData.dispatchGeneration) {
      return { ok: false as const, outcome: 'stale_generation' as const };
    }

    const leaseActive =
      locked.status === CampaignStatus.RUNNING &&
      locked.dispatch_owner_id !== null &&
      locked.dispatch_lease_expires_at !== null &&
      locked.dispatch_lease_expires_at.getTime() > Date.now();
    if (leaseActive) {
      return { ok: false as const, outcome: 'lease_active' as const };
    }

    await tx.campaign.update({
      where: { id: locked.id },
      data: {
        status: CampaignStatus.RUNNING,
        dispatchOwnerId: ownerId,
        dispatchLeaseExpiresAt: new Date(Date.now() + leaseDurationMs),
        startedAt: locked.started_at ?? new Date(),
      },
    });

    return { ok: true as const };
  });

  if (!claimResult.ok) {
    return {
      outcome: claimResult.outcome,
      preparedCount: 0,
      skippedCount: 0,
      nextCursorId: null,
    };
  }

  const batchResult = await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        status: CampaignStatus;
        dispatch_owner_id: string | null;
        dispatch_generation: number;
        dispatch_prepared_at: Date | null;
      }>
    >`
      SELECT id, status, dispatch_owner_id, dispatch_generation, dispatch_prepared_at
      FROM campaigns
      WHERE id = ${jobData.campaignId}::uuid AND tenant_id = ${jobData.tenantId}::uuid
      FOR UPDATE
    `;
    const locked = rows[0];
    if (
      !locked ||
      locked.status !== CampaignStatus.RUNNING ||
      locked.dispatch_owner_id !== ownerId ||
      locked.dispatch_generation !== jobData.dispatchGeneration ||
      locked.dispatch_prepared_at !== null
    ) {
      return {
        outcome: 'ownership_lost' as const,
        preparedCount: 0,
        skippedCount: 0,
        nextCursorId: null,
      };
    }

    await hooks?.onBeforeBatchWrite?.();

    const batch = await tx.campaignRecipient.findMany({
      where: {
        tenantId: jobData.tenantId,
        campaignId: jobData.campaignId,
        status: CampaignRecipientStatus.PENDING,
        messageId: null,
        ...(jobData.cursorId ? { id: { gt: jobData.cursorId } } : {}),
      },
      orderBy: { id: 'asc' },
      take: batchSize,
      include: {
        contact: {
          select: {
            id: true,
            deletedAt: true,
            consentStatus: true,
            consentRecords: {
              where: { purpose: { in: [...MARKETING_CONSENT_PURPOSES] } },
              orderBy: CONSENT_RECORD_ORDER_BY,
              take: 1,
              select: { purpose: true, status: true },
            },
          },
        },
      },
    });

    const now = new Date();
    let preparedCount = 0;
    let skippedCount = 0;

    for (const rec of batch) {
      if (rec.contact.deletedAt !== null) {
        const res = await tx.campaignRecipient.updateMany({
          where: {
            id: rec.id,
            tenantId: jobData.tenantId,
            campaignId: jobData.campaignId,
            status: CampaignRecipientStatus.PENDING,
            messageId: null,
          },
          data: {
            status: CampaignRecipientStatus.SKIPPED,
            errorCode: 'ARCHIVED_CONTACT',
            failureMessage: 'Contact was archived before dispatch preparation',
          },
        });
        skippedCount += res.count;
        continue;
      }

      const effectiveConsent = resolveEffectiveMarketingConsent(
        rec.contact.consentStatus,
        rec.contact.consentRecords,
      );
      if (effectiveConsent === ConsentStatus.OPTED_OUT) {
        const res = await tx.campaignRecipient.updateMany({
          where: {
            id: rec.id,
            tenantId: jobData.tenantId,
            campaignId: jobData.campaignId,
            status: CampaignRecipientStatus.PENDING,
            messageId: null,
          },
          data: {
            status: CampaignRecipientStatus.SKIPPED,
            errorCode: 'CONSENT_OPTED_OUT',
            failureMessage: 'Contact opted out of marketing messages before dispatch preparation',
          },
        });
        skippedCount += res.count;
        continue;
      }

      if (effectiveConsent !== ConsentStatus.OPTED_IN) {
        const res = await tx.campaignRecipient.updateMany({
          where: {
            id: rec.id,
            tenantId: jobData.tenantId,
            campaignId: jobData.campaignId,
            status: CampaignRecipientStatus.PENDING,
            messageId: null,
          },
          data: {
            status: CampaignRecipientStatus.SKIPPED,
            errorCode: 'CONSENT_UNKNOWN',
            failureMessage: 'Contact lacks explicit marketing opt-in before dispatch preparation',
          },
        });
        skippedCount += res.count;
        continue;
      }

      const res = await tx.campaignRecipient.updateMany({
        where: {
          id: rec.id,
          tenantId: jobData.tenantId,
          campaignId: jobData.campaignId,
          status: CampaignRecipientStatus.PENDING,
          messageId: null,
        },
        data: {
          status: CampaignRecipientStatus.QUEUED,
          queuedAt: now,
        },
      });
      preparedCount += res.count;
    }

    const hasMore = batch.length === batchSize;
    const lastId = batch.length > 0 ? batch[batch.length - 1]!.id : null;

    if (hasMore && lastId) {
      // Hand off cleanly to continuation job while preserving lease expiry window for recovery
      await tx.campaign.update({
        where: { id: locked.id },
        data: {
          dispatchOwnerId: null,
          dispatchLeaseExpiresAt: new Date(Date.now() + leaseDurationMs),
        },
      });
      return {
        outcome: 'prepared_more' as const,
        preparedCount,
        skippedCount,
        nextCursorId: lastId,
      };
    }

    // All PENDING recipients are now prepared (QUEUED with messageId = null) or SKIPPED.
    // Do NOT mark Campaign.status = COMPLETED; Phase 10.4.3 handles live Meta delivery.
    await tx.campaign.update({
      where: { id: locked.id },
      data: {
        dispatchPreparedAt: now,
        dispatchOwnerId: null,
        dispatchLeaseExpiresAt: null,
      },
    });

    return {
      outcome: 'preparation_completed' as const,
      preparedCount,
      skippedCount,
      nextCursorId: null,
    };
  });

  if (batchResult.outcome === 'prepared_more' && batchResult.nextCursorId) {
    await hooks?.onBeforeContinuationEnqueue?.();
    if (continuationDispatcher) {
      await continuationDispatcher.enqueue({
        campaignId: jobData.campaignId,
        tenantId: jobData.tenantId,
        dispatchGeneration: jobData.dispatchGeneration,
        cursorId: batchResult.nextCursorId,
        batchSize,
        trigger: 'continuation',
      });
    }
  }

  logger.info(
    {
      campaignId: jobData.campaignId,
      tenantId: jobData.tenantId,
      dispatchGeneration: jobData.dispatchGeneration,
      outcome: batchResult.outcome,
      preparedCount: batchResult.preparedCount,
      skippedCount: batchResult.skippedCount,
    },
    'Processed campaign dispatch preparation batch',
  );

  return batchResult;
}

export function registerCampaignDispatchWorker(
  connection: ConnectionOptions,
  db: DatabaseService,
  concurrency: number,
  logger: WorkerLogger,
): {
  worker: Worker<CampaignDispatchJobPayload>;
  closeQueue: () => Promise<void>;
} {
  const continuationQueue = new Queue<CampaignDispatchJobPayload>(QUEUE_NAMES.CAMPAIGN_DISPATCH, {
    connection,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 2_000 },
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    },
  });

  const continuationDispatcher: CampaignContinuationDispatcher = {
    enqueue: async (payload, options) => {
      const jobId =
        options?.jobId ??
        buildWorkerCampaignDispatchJobId(
          payload.campaignId,
          payload.dispatchGeneration,
          payload.cursorId,
        );
      await continuationQueue.add('dispatch-campaign', payload, { jobId });
    },
  };

  const worker = new Worker<CampaignDispatchJobPayload>(
    QUEUE_NAMES.CAMPAIGN_DISPATCH,
    async (job) => {
      await processCampaignDispatchJob(db, job.data, logger, continuationDispatcher);
    },
    {
      connection,
      concurrency,
      settings: {
        backoffStrategy: (attemptsMade: number) => {
          const base = Math.min(2_000 * Math.pow(2, Math.max(0, attemptsMade - 1)), 60_000);
          return base + Math.floor(Math.random() * 500);
        },
      },
    },
  );

  worker.on('error', (err) => {
    logger.error({ err, queue: QUEUE_NAMES.CAMPAIGN_DISPATCH }, 'Campaign dispatch worker error');
  });

  return {
    worker,
    closeQueue: async () => {
      await continuationQueue.close();
    },
  };
}
