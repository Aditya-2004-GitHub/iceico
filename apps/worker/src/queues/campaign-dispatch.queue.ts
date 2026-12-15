import { randomUUID } from 'node:crypto';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import {
  CampaignMaterializationStatus,
  CampaignRecipientStatus,
  CampaignStatus,
  ConsentStatus,
  ConversationStatus,
  type DatabaseService,
  MediaProcessingStatus,
  MediaScanStatus,
  MediaType,
  MessageDirection,
  MessageStatus,
  MessageType,
  PhoneNumberStatus,
  type Prisma,
  TemplateStatus,
  WabaStatus,
} from '@whatsapp-saas/database';
import { QUEUE_NAMES } from '@whatsapp-saas/shared-config';
import type {
  CampaignDispatchJobPayload,
  OutboundMessageJobPayload,
} from '@whatsapp-saas/shared-types';
import {
  CONSENT_RECORD_ORDER_BY,
  MARKETING_CONSENT_PURPOSES,
  resolveEffectiveMarketingConsent,
} from '@whatsapp-saas/shared-utils';
import type { WorkerLogger } from '../logger.js';
import { runWithWorkerTenantContext } from './bootstrap.queue.js';
import { tryFinalizeCampaignCompletionTx } from './campaign-recipient-sync.js';
import { RELEASE_LOCK_LUA, type RecoveryLockRedis } from './media-processing.queue.js';

export type CampaignDispatchOutcome =
  | 'prepared_more'
  | 'preparation_completed'
  | 'sent_more'
  | 'send_batch_dispatched'
  | 'already_prepared'
  | 'already_completed'
  | 'stale_generation'
  | 'lease_active'
  | 'ownership_lost'
  | 'ineligible_status'
  | 'not_materialized'
  | 'failed_precondition'
  | 'not_found';

export interface OutboundEnqueueDispatcher {
  enqueue: (payload: OutboundMessageJobPayload, options?: { jobId?: string }) => Promise<void>;
}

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
  sendCursorId?: string | null,
  isSendPhase?: boolean,
): string {
  if (sendCursorId) {
    return `camp-dispatch-${campaignId}-gen-${dispatchGeneration}-send-after-${sendCursorId}`;
  }
  if (isSendPhase) {
    return `camp-dispatch-${campaignId}-gen-${dispatchGeneration}-send-start`;
  }
  const suffix = cursorId ? `after-${cursorId}` : 'start';
  return `camp-dispatch-${campaignId}-gen-${dispatchGeneration}-${suffix}`;
}

function resolveSnapshotVariable(mapping: unknown, snapshotJson: Prisma.JsonValue): string {
  if (typeof mapping !== 'string') return '';
  const snap =
    typeof snapshotJson === 'object' && snapshotJson !== null && !Array.isArray(snapshotJson)
      ? (snapshotJson as Record<string, unknown>)
      : {};
  const trimmed = mapping.trim();
  if (trimmed === 'snapshot.displayName') {
    return typeof snap['displayName'] === 'string' && snap['displayName'].trim().length > 0
      ? snap['displayName'].trim()
      : 'Customer';
  }
  if (trimmed === 'snapshot.phoneE164') {
    return typeof snap['phoneE164'] === 'string' ? snap['phoneE164'] : '';
  }
  if (trimmed === 'snapshot.email') {
    return typeof snap['email'] === 'string' ? snap['email'] : '';
  }
  return trimmed;
}

function buildRenderedTemplateComponents(
  componentsJson: Prisma.JsonValue,
  configJson: Prisma.JsonValue,
  snapshotJson: Prisma.JsonValue,
): unknown[] {
  const components = Array.isArray(componentsJson) ? componentsJson : [];
  const config =
    typeof configJson === 'object' && configJson !== null && !Array.isArray(configJson)
      ? (configJson as Record<string, unknown>)
      : {};
  const rawVars = config['templateVariables'];
  const vars =
    typeof rawVars === 'object' && rawVars !== null && !Array.isArray(rawVars)
      ? (rawVars as Record<string, unknown>)
      : {};

  const rendered: unknown[] = [];
  for (const raw of components) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const comp = raw as Record<string, unknown>;
    const type = typeof comp['type'] === 'string' ? comp['type'].toUpperCase() : '';
    if (type !== 'HEADER' && type !== 'BODY') continue;
    if (type === 'HEADER') {
      const format = typeof comp['format'] === 'string' ? comp['format'].toUpperCase() : 'TEXT';
      if (format !== 'TEXT') continue;
    }
    const text = typeof comp['text'] === 'string' ? comp['text'] : '';
    const matches = [...text.matchAll(/\{\{(\d+)\}\}/g)];
    if (matches.length === 0) continue;
    const seen = new Set<string>();
    const parameters: Array<{ type: 'text'; text: string }> = [];
    for (const m of matches) {
      const idx = m[1]!;
      if (seen.has(idx)) continue;
      seen.add(idx);
      parameters.push({ type: 'text', text: resolveSnapshotVariable(vars[idx], snapshotJson) });
    }
    if (parameters.length > 0) {
      rendered.push({ type: type.toLowerCase(), parameters });
    }
  }
  return rendered;
}

export async function processCampaignDispatchJob(
  db: DatabaseService,
  jobData: CampaignDispatchJobPayload,
  logger: WorkerLogger,
  continuationDispatcher?: CampaignContinuationDispatcher,
  hooks?: CampaignDispatchHooks,
  outboundDispatcher?: OutboundEnqueueDispatcher,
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
    if (locked.status === CampaignStatus.COMPLETED) {
      return { ok: false as const, outcome: 'already_completed' as const };
    }
    if (locked.status !== CampaignStatus.QUEUED && locked.status !== CampaignStatus.RUNNING) {
      return { ok: false as const, outcome: 'ineligible_status' as const };
    }
    if (locked.materialization_status !== CampaignMaterializationStatus.COMPLETED) {
      return { ok: false as const, outcome: 'not_materialized' as const };
    }
    if (locked.dispatch_prepared_at !== null && !outboundDispatcher) {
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

    return { ok: true as const, isPrepared: locked.dispatch_prepared_at !== null };
  });

  if (!claimResult.ok) {
    return {
      outcome: claimResult.outcome,
      preparedCount: 0,
      skippedCount: 0,
      nextCursorId: null,
    };
  }

  if (claimResult.isPrepared && outboundDispatcher) {
    return processCampaignSendingBatch(
      db,
      jobData,
      ownerId,
      leaseDurationMs,
      batchSize,
      logger,
      outboundDispatcher,
      continuationDispatcher,
      hooks,
    );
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
    await tx.campaign.update({
      where: { id: locked.id },
      data: {
        dispatchPreparedAt: now,
        dispatchOwnerId: null,
        dispatchLeaseExpiresAt: outboundDispatcher ? new Date(Date.now() + leaseDurationMs) : null,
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
  } else if (
    batchResult.outcome === 'preparation_completed' &&
    outboundDispatcher &&
    continuationDispatcher
  ) {
    await continuationDispatcher.enqueue(
      {
        campaignId: jobData.campaignId,
        tenantId: jobData.tenantId,
        dispatchGeneration: jobData.dispatchGeneration,
        batchSize,
        trigger: 'send_continuation',
      },
      {
        jobId: buildWorkerCampaignDispatchJobId(
          jobData.campaignId,
          jobData.dispatchGeneration,
          null,
          null,
          true,
        ),
      },
    );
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
  outboundDispatcher?: OutboundEnqueueDispatcher,
  queueName: string = QUEUE_NAMES.CAMPAIGN_DISPATCH,
): {
  worker: Worker<CampaignDispatchJobPayload>;
  dispatcher: CampaignContinuationDispatcher;
  closeQueue: () => Promise<void>;
} {
  const continuationQueue = new Queue<CampaignDispatchJobPayload>(queueName, {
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
          payload.sendCursorId,
          payload.trigger === 'send_continuation',
        );
      await continuationQueue.add('dispatch-campaign', payload, { jobId });
    },
  };

  const worker = new Worker<CampaignDispatchJobPayload>(
    queueName,
    async (job) => {
      await processCampaignDispatchJob(
        db,
        job.data,
        logger,
        continuationDispatcher,
        undefined,
        outboundDispatcher,
      );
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
    dispatcher: continuationDispatcher,
    closeQueue: async () => {
      await continuationQueue.close();
    },
  };
}

function hasImageHeaderComponent(componentsJson: Prisma.JsonValue): boolean {
  const components = Array.isArray(componentsJson) ? componentsJson : [];
  for (const raw of components) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const comp = raw as Record<string, unknown>;
    const type = typeof comp['type'] === 'string' ? comp['type'].toUpperCase() : '';
    if (type === 'HEADER') {
      const format = typeof comp['format'] === 'string' ? comp['format'].toUpperCase() : 'TEXT';
      if (format === 'IMAGE') return true;
    }
  }
  return false;
}

function getHeaderMediaAssetIdFromConfig(configJson: Prisma.JsonValue): string | null {
  const config =
    typeof configJson === 'object' && configJson !== null && !Array.isArray(configJson)
      ? (configJson as Record<string, unknown>)
      : {};
  const raw = config['headerMediaAssetId'];
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
}

function validateScheduledTemplateCompatibility(
  componentsJson: Prisma.JsonValue,
  configJson: Prisma.JsonValue,
): string | null {
  const components = Array.isArray(componentsJson) ? componentsJson : [];
  const config =
    typeof configJson === 'object' && configJson !== null && !Array.isArray(configJson)
      ? (configJson as Record<string, unknown>)
      : {};
  const rawVars = config['templateVariables'];
  const templateVariables =
    typeof rawVars === 'object' && rawVars !== null && !Array.isArray(rawVars)
      ? (rawVars as Record<string, unknown>)
      : {};
  const requiredIndices = new Set<number>();

  for (const raw of components) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
    const comp = raw as Record<string, unknown>;
    const type = typeof comp['type'] === 'string' ? comp['type'].toUpperCase() : '';
    if (type === 'HEADER') {
      const format = typeof comp['format'] === 'string' ? comp['format'].toUpperCase() : 'TEXT';
      if (format === 'IMAGE') {
        if (!getHeaderMediaAssetIdFromConfig(configJson)) {
          return 'A header image is required for templates with an IMAGE header';
        }
      } else if (format !== 'TEXT') {
        return `Template header format ${format} is not supported for campaign dispatch`;
      }
      const text = typeof comp['text'] === 'string' ? comp['text'] : '';
      for (const m of text.matchAll(/\{\{(\d+)\}\}/g)) {
        requiredIndices.add(Number(m[1]));
      }
    } else if (type === 'BODY') {
      const text = typeof comp['text'] === 'string' ? comp['text'] : '';
      for (const m of text.matchAll(/\{\{(\d+)\}\}/g)) {
        requiredIndices.add(Number(m[1]));
      }
    }
  }

  for (const idx of requiredIndices) {
    const val = templateVariables[String(idx)];
    if (typeof val !== 'string' || val.trim().length === 0) {
      return `Missing template variable mapping for parameter {{${idx}}}`;
    }
  }

  return null;
}

export interface CampaignRecoveryHooks {
  onBeforePostCommitEnqueue?: () => Promise<void> | void;
  onAfterPostCommitEnqueueBeforeMark?: () => Promise<void> | void;
}

export async function recoverTenantCampaignDispatches(
  db: DatabaseService,
  tenantId: string,
  dispatcher: CampaignContinuationDispatcher,
  logger: WorkerLogger,
  options?: {
    limit?: number;
    now?: Date;
    hooks?: CampaignRecoveryHooks;
  },
): Promise<{
  scheduledTriggered: number;
  scheduledFailed: number;
  recovered: number;
  staleReclaimed: number;
  failed: number;
}> {
  const limit = options?.limit ?? 20;
  const now = options?.now ?? new Date();
  const staleQueuedCutoff = new Date(now.getTime() - 60_000);

  const txResult = await runWithWorkerTenantContext(db, tenantId, async (tx) => {
    const candidates: Array<{ campaignId: string; dispatchGeneration: number }> = [];
    let scheduledTriggered = 0;
    let scheduledFailed = 0;
    let staleReclaimed = 0;

    // 1. Claim due SCHEDULED campaigns (scheduledAt <= now, materializationStatus = COMPLETED)
    const dueScheduled = await tx.campaign.findMany({
      where: {
        tenantId,
        status: CampaignStatus.SCHEDULED,
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        scheduledAt: { not: null, lte: now },
      },
      orderBy: [{ scheduledAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true },
    });

    for (const row of dueScheduled) {
      const lockedRows = await tx.$queryRaw<
        Array<{
          id: string;
          status: CampaignStatus;
          materialization_status: CampaignMaterializationStatus;
          scheduled_at: Date | null;
          template_id: string | null;
          config_json: Prisma.JsonValue;
          dispatch_generation: number;
        }>
      >`
        SELECT id, status, materialization_status, scheduled_at, template_id, config_json, dispatch_generation
        FROM campaigns
        WHERE id = ${row.id}::uuid AND tenant_id = ${tenantId}::uuid
        FOR UPDATE SKIP LOCKED
      `;
      const locked = lockedRows[0];
      if (
        !locked ||
        locked.status !== CampaignStatus.SCHEDULED ||
        locked.materialization_status !== CampaignMaterializationStatus.COMPLETED ||
        !locked.scheduled_at ||
        locked.scheduled_at.getTime() > now.getTime()
      ) {
        continue;
      }

      let preconditionError: string | null = null;
      if (!locked.template_id) {
        preconditionError = 'An APPROVED template is required before campaign dispatch';
      } else {
        const template = await tx.messageTemplate.findFirst({
          where: { id: locked.template_id, tenantId },
          select: { id: true, wabaId: true, status: true, componentsJson: true },
        });
        if (!template || template.status !== TemplateStatus.APPROVED) {
          preconditionError = 'Approved WhatsApp template is unavailable for sending';
        } else {
          const compatError = validateScheduledTemplateCompatibility(
            template.componentsJson,
            locked.config_json,
          );
          if (compatError) {
            preconditionError = compatError;
          } else {
            const phone = await tx.phoneNumber.findFirst({
              where: {
                tenantId,
                wabaId: template.wabaId,
                status: PhoneNumberStatus.CONNECTED,
                waba: { status: WabaStatus.CONNECTED },
              },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              select: { id: true },
            });
            if (!phone) {
              preconditionError = 'No connected WhatsApp phone number available for template WABA';
            } else if (hasImageHeaderComponent(template.componentsJson)) {
              const headerMediaAssetId = getHeaderMediaAssetIdFromConfig(locked.config_json);
              const headerAsset = headerMediaAssetId
                ? await tx.mediaAsset.findFirst({
                    where: { id: headerMediaAssetId, tenantId, deletedAt: null },
                    select: { id: true, mediaType: true, processingStatus: true, scanStatus: true },
                  })
                : null;
              if (
                !headerAsset ||
                headerAsset.mediaType !== MediaType.IMAGE ||
                headerAsset.processingStatus !== MediaProcessingStatus.READY ||
                headerAsset.scanStatus === MediaScanStatus.INFECTED
              ) {
                preconditionError =
                  'Campaign header image asset is missing, deleted, or unavailable for sending';
              }
            }
          }
        }
      }

      if (preconditionError) {
        await tx.campaign.update({
          where: { id: locked.id },
          data: {
            status: CampaignStatus.FAILED,
            dispatchError: preconditionError.slice(0, 500),
            dispatchOwnerId: null,
            dispatchLeaseExpiresAt: null,
          },
        });
        logger.warn(
          { tenantId, campaignId: locked.id, reason: preconditionError.slice(0, 200) },
          'Scheduled campaign failed eligibility validation before dispatch',
        );
        scheduledFailed += 1;
        continue;
      }

      const nextGen = locked.dispatch_generation + 1;
      await tx.campaign.update({
        where: { id: locked.id },
        data: {
          status: CampaignStatus.QUEUED,
          dispatchGeneration: nextGen,
          dispatchOwnerId: null,
          dispatchLeaseExpiresAt: null,
          dispatchEnqueuedAt: null,
          dispatchPreparedAt: null,
          dispatchError: null,
        },
      });
      scheduledTriggered += 1;
      candidates.push({ campaignId: locked.id, dispatchGeneration: nextGen });
    }

    // 2. Reclaim RUNNING campaigns with expired leases that have not completed preparation
    const expiredRunning = await tx.campaign.findMany({
      where: {
        tenantId,
        status: CampaignStatus.RUNNING,
        dispatchPreparedAt: null,
        dispatchLeaseExpiresAt: { not: null, lte: now },
      },
      orderBy: [{ dispatchLeaseExpiresAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true },
    });

    for (const row of expiredRunning) {
      const lockedRows = await tx.$queryRaw<
        Array<{
          id: string;
          status: CampaignStatus;
          dispatch_generation: number;
          dispatch_lease_expires_at: Date | null;
          dispatch_prepared_at: Date | null;
        }>
      >`
        SELECT id, status, dispatch_generation, dispatch_lease_expires_at, dispatch_prepared_at
        FROM campaigns
        WHERE id = ${row.id}::uuid AND tenant_id = ${tenantId}::uuid
        FOR UPDATE SKIP LOCKED
      `;
      const locked = lockedRows[0];
      if (
        !locked ||
        locked.status !== CampaignStatus.RUNNING ||
        locked.dispatch_prepared_at !== null ||
        !locked.dispatch_lease_expires_at ||
        locked.dispatch_lease_expires_at.getTime() > now.getTime()
      ) {
        continue;
      }
      const nextGen = locked.dispatch_generation + 1;
      await tx.campaign.update({
        where: { id: locked.id },
        data: {
          dispatchGeneration: nextGen,
          dispatchOwnerId: null,
          dispatchLeaseExpiresAt: null,
          dispatchEnqueuedAt: null,
        },
      });
      staleReclaimed += 1;
      candidates.push({ campaignId: locked.id, dispatchGeneration: nextGen });
    }

    // 3. Enqueue QUEUED campaigns where initial enqueue failed or job was never claimed
    const pendingQueued = await tx.campaign.findMany({
      where: {
        tenantId,
        status: CampaignStatus.QUEUED,
        dispatchPreparedAt: null,
        OR: [
          { dispatchEnqueuedAt: null },
          { dispatchOwnerId: null, updatedAt: { lt: staleQueuedCutoff } },
        ],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true, dispatchGeneration: true },
    });

    for (const q of pendingQueued) {
      if (!candidates.some((c) => c.campaignId === q.id)) {
        candidates.push({ campaignId: q.id, dispatchGeneration: q.dispatchGeneration });
      }
    }

    return { candidates, scheduledTriggered, scheduledFailed, staleReclaimed };
  });

  // Post-commit: enqueue outside PostgreSQL transaction, reusing deterministic jobId
  let recovered = 0;
  let failed = 0;
  for (const item of txResult.candidates) {
    try {
      await options?.hooks?.onBeforePostCommitEnqueue?.();
      await dispatcher.enqueue(
        {
          campaignId: item.campaignId,
          tenantId,
          dispatchGeneration: item.dispatchGeneration,
          trigger: 'recovery',
        },
        {
          jobId: buildWorkerCampaignDispatchJobId(item.campaignId, item.dispatchGeneration),
        },
      );
      await options?.hooks?.onAfterPostCommitEnqueueBeforeMark?.();
      await runWithWorkerTenantContext(db, tenantId, async (tx) => {
        await tx.campaign.updateMany({
          where: {
            id: item.campaignId,
            tenantId,
            status: { in: [CampaignStatus.QUEUED, CampaignStatus.RUNNING] },
            dispatchGeneration: item.dispatchGeneration,
            dispatchEnqueuedAt: null,
          },
          data: { dispatchEnqueuedAt: new Date() },
        });
      });
      recovered += 1;
    } catch (err) {
      failed += 1;
      logger.warn(
        {
          tenantId,
          campaignId: item.campaignId,
          dispatchGeneration: item.dispatchGeneration,
          errName: err instanceof Error ? err.name : 'UnknownError',
        },
        'Campaign dispatch recovery enqueue failed',
      );
    }
  }

  return {
    scheduledTriggered: txResult.scheduledTriggered,
    scheduledFailed: txResult.scheduledFailed,
    recovered,
    staleReclaimed: txResult.staleReclaimed,
    failed,
  };
}

export async function runCampaignDispatchRecoverySweep(params: {
  db: DatabaseService;
  redis: RecoveryLockRedis;
  dispatcher: CampaignContinuationDispatcher;
  logger: WorkerLogger;
  lockKey?: string;
  lockTtlMs?: number;
  tenantBatchSize?: number;
  perTenantLimit?: number;
  now?: Date;
  hooks?: CampaignRecoveryHooks;
}): Promise<{
  acquired: boolean;
  tenantsScanned: number;
  scheduledTriggered: number;
  scheduledFailed: number;
  recovered: number;
  staleReclaimed: number;
  failed: number;
}> {
  const lockKey = params.lockKey ?? 'lock:campaign:dispatch:recovery';
  const lockTtlMs = params.lockTtlMs ?? 25_000;
  const tenantBatchSize = params.tenantBatchSize ?? 50;
  const perTenantLimit = params.perTenantLimit ?? 20;
  const ownerToken = randomUUID();

  let lockResult: string | null;
  try {
    lockResult = await params.redis.set(lockKey, ownerToken, 'PX', lockTtlMs, 'NX');
  } catch (err) {
    params.logger.warn(
      { errName: err instanceof Error ? err.name : 'UnknownError' },
      'Unable to acquire Redis lock for campaign dispatch recovery sweep',
    );
    return {
      acquired: false,
      tenantsScanned: 0,
      scheduledTriggered: 0,
      scheduledFailed: 0,
      recovered: 0,
      staleReclaimed: 0,
      failed: 0,
    };
  }

  if (lockResult !== 'OK') {
    params.logger.debug?.(
      { lockKey },
      'Skipped campaign dispatch recovery sweep; Redis lock held by another worker',
    );
    return {
      acquired: false,
      tenantsScanned: 0,
      scheduledTriggered: 0,
      scheduledFailed: 0,
      recovered: 0,
      staleReclaimed: 0,
      failed: 0,
    };
  }

  let tenantsScanned = 0;
  let scheduledTriggered = 0;
  let scheduledFailed = 0;
  let recovered = 0;
  let staleReclaimed = 0;
  let failed = 0;

  try {
    let cursorId: string | undefined;
    while (true) {
      const tenants = await params.db.client.tenant.findMany({
        where: { status: 'ACTIVE' },
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
        orderBy: [{ id: 'asc' }],
        take: tenantBatchSize,
        select: { id: true },
      });
      if (tenants.length === 0) break;

      for (const tenant of tenants) {
        tenantsScanned += 1;
        const res = await recoverTenantCampaignDispatches(
          params.db,
          tenant.id,
          params.dispatcher,
          params.logger,
          {
            limit: perTenantLimit,
            now: params.now,
            hooks: params.hooks,
          },
        );
        scheduledTriggered += res.scheduledTriggered;
        scheduledFailed += res.scheduledFailed;
        recovered += res.recovered;
        staleReclaimed += res.staleReclaimed;
        failed += res.failed;
      }

      if (tenants.length < tenantBatchSize) break;
      cursorId = tenants[tenants.length - 1]!.id;
    }

    if (
      scheduledTriggered > 0 ||
      scheduledFailed > 0 ||
      recovered > 0 ||
      staleReclaimed > 0 ||
      failed > 0
    ) {
      params.logger.info(
        {
          tenantsScanned,
          scheduledTriggered,
          scheduledFailed,
          recovered,
          staleReclaimed,
          failed,
        },
        'Completed campaign dispatch recovery sweep',
      );
    }

    return {
      acquired: true,
      tenantsScanned,
      scheduledTriggered,
      scheduledFailed,
      recovered,
      staleReclaimed,
      failed,
    };
  } finally {
    await params.redis.eval(RELEASE_LOCK_LUA, 1, lockKey, ownerToken).catch(() => {});
  }
}

async function processCampaignSendingBatch(
  db: DatabaseService,
  jobData: CampaignDispatchJobPayload,
  ownerId: string,
  leaseDurationMs: number,
  batchSize: number,
  logger: WorkerLogger,
  outboundDispatcher: OutboundEnqueueDispatcher,
  continuationDispatcher?: CampaignContinuationDispatcher,
  hooks?: CampaignDispatchHooks,
): Promise<{
  outcome: CampaignDispatchOutcome;
  preparedCount: number;
  skippedCount: number;
  nextCursorId: string | null;
}> {
  const txResult = await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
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
      locked.dispatch_prepared_at === null
    ) {
      return {
        outcome: 'ownership_lost' as const,
        messagesToEnqueue: [] as Array<{ messageId: string; purpose: string }>,
        skippedCount: 0,
        nextCursorId: null as string | null,
      };
    }

    await hooks?.onBeforeBatchWrite?.();

    const campaign = await tx.campaign.findFirst({
      where: { id: locked.id, tenantId: jobData.tenantId },
      include: {
        template: {
          select: {
            id: true,
            wabaId: true,
            name: true,
            language: true,
            status: true,
            componentsJson: true,
          },
        },
      },
    });
    if (!campaign?.template || campaign.template.status !== TemplateStatus.APPROVED) {
      await tx.campaign.update({
        where: { id: locked.id },
        data: {
          status: CampaignStatus.FAILED,
          dispatchError: 'Approved WhatsApp template is unavailable for sending',
          dispatchOwnerId: null,
          dispatchLeaseExpiresAt: null,
        },
      });
      return {
        outcome: 'failed_precondition' as const,
        messagesToEnqueue: [] as Array<{ messageId: string; purpose: string }>,
        skippedCount: 0,
        nextCursorId: null as string | null,
      };
    }

    const phone = await tx.phoneNumber.findFirst({
      where: {
        tenantId: jobData.tenantId,
        wabaId: campaign.template.wabaId,
        status: PhoneNumberStatus.CONNECTED,
        waba: { status: WabaStatus.CONNECTED },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, wabaId: true },
    });
    if (!phone) {
      await tx.campaign.update({
        where: { id: locked.id },
        data: {
          status: CampaignStatus.FAILED,
          dispatchError: 'No connected WhatsApp phone number available for template WABA',
          dispatchOwnerId: null,
          dispatchLeaseExpiresAt: null,
        },
      });
      return {
        outcome: 'failed_precondition' as const,
        messagesToEnqueue: [] as Array<{ messageId: string; purpose: string }>,
        skippedCount: 0,
        nextCursorId: null as string | null,
      };
    }

    let resolvedHeaderMediaAssetId: string | null = null;
    if (hasImageHeaderComponent(campaign.template.componentsJson)) {
      const candidateMediaId = getHeaderMediaAssetIdFromConfig(campaign.configJson);
      const headerAsset = candidateMediaId
        ? await tx.mediaAsset.findFirst({
            where: { id: candidateMediaId, tenantId: jobData.tenantId, deletedAt: null },
            select: { id: true, mediaType: true, processingStatus: true, scanStatus: true },
          })
        : null;
      if (
        !headerAsset ||
        headerAsset.mediaType !== MediaType.IMAGE ||
        headerAsset.processingStatus !== MediaProcessingStatus.READY ||
        headerAsset.scanStatus === MediaScanStatus.INFECTED
      ) {
        await tx.campaign.update({
          where: { id: locked.id },
          data: {
            status: CampaignStatus.FAILED,
            dispatchError:
              'Campaign header image asset is missing, deleted, or unavailable for sending',
            dispatchOwnerId: null,
            dispatchLeaseExpiresAt: null,
          },
        });
        return {
          outcome: 'failed_precondition' as const,
          messagesToEnqueue: [] as Array<{ messageId: string; purpose: string }>,
          skippedCount: 0,
          nextCursorId: null as string | null,
        };
      }
      resolvedHeaderMediaAssetId = headerAsset.id;
    }

    const batch = await tx.campaignRecipient.findMany({
      where: {
        tenantId: jobData.tenantId,
        campaignId: jobData.campaignId,
        status: CampaignRecipientStatus.QUEUED,
        messageId: null,
        ...(jobData.sendCursorId ? { id: { gt: jobData.sendCursorId } } : {}),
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

    const messagesToEnqueue: Array<{ messageId: string; purpose: string }> = [];
    let skippedCount = 0;
    const now = new Date();

    for (const rec of batch) {
      if (rec.contact.deletedAt !== null) {
        const res = await tx.campaignRecipient.updateMany({
          where: {
            id: rec.id,
            tenantId: jobData.tenantId,
            campaignId: jobData.campaignId,
            status: CampaignRecipientStatus.QUEUED,
            messageId: null,
          },
          data: {
            status: CampaignRecipientStatus.SKIPPED,
            errorCode: 'ARCHIVED_CONTACT',
            failureMessage: 'Contact was archived before live outbound dispatch',
          },
        });
        skippedCount += res.count;
        continue;
      }

      const effectiveConsent = resolveEffectiveMarketingConsent(
        rec.contact.consentStatus,
        rec.contact.consentRecords,
      );
      if (effectiveConsent !== ConsentStatus.OPTED_IN) {
        const res = await tx.campaignRecipient.updateMany({
          where: {
            id: rec.id,
            tenantId: jobData.tenantId,
            campaignId: jobData.campaignId,
            status: CampaignRecipientStatus.QUEUED,
            messageId: null,
          },
          data: {
            status: CampaignRecipientStatus.SKIPPED,
            errorCode:
              effectiveConsent === ConsentStatus.OPTED_OUT
                ? 'CONSENT_OPTED_OUT'
                : 'CONSENT_UNKNOWN',
            failureMessage: 'Recipient consent no longer permits marketing send',
          },
        });
        skippedCount += res.count;
        continue;
      }

      let conversation = await tx.conversation.findFirst({
        where: {
          tenantId: jobData.tenantId,
          contactId: rec.contactId,
          phoneNumberId: phone.id,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true },
      });
      if (!conversation) {
        conversation = await tx.conversation.create({
          data: {
            tenantId: jobData.tenantId,
            contactId: rec.contactId,
            phoneNumberId: phone.id,
            status: ConversationStatus.OPEN,
            lastMessageAt: now,
            lastMessagePreview: `[Campaign Template] ${campaign.template.name}`.slice(0, 120),
          },
          select: { id: true },
        });
      }

      const idempotencyKey = `camp:${jobData.campaignId}:rec:${rec.id}`;
      let msg = await tx.message.findFirst({
        where: { tenantId: jobData.tenantId, idempotencyKey },
        select: { id: true, purpose: true, status: true },
      });

      if (!msg) {
        const components = buildRenderedTemplateComponents(
          campaign.template.componentsJson,
          campaign.configJson,
          rec.snapshotJson,
        );
        msg = await tx.message.create({
          data: {
            tenantId: jobData.tenantId,
            conversationId: conversation.id,
            wabaId: phone.wabaId,
            phoneNumberId: phone.id,
            contactId: rec.contactId,
            direction: MessageDirection.OUTBOUND,
            type: MessageType.TEMPLATE,
            status: MessageStatus.QUEUED,
            purpose: 'whatsapp_marketing',
            templateId: campaign.template.id,
            templateName: campaign.template.name,
            templateLanguage: campaign.template.language,
            ...(resolvedHeaderMediaAssetId ? { mediaAssetId: resolvedHeaderMediaAssetId } : {}),
            idempotencyKey,
            payloadJson: {
              templateName: campaign.template.name,
              languageCode: campaign.template.language,
              components: components as Prisma.InputJsonValue,
              campaignId: jobData.campaignId,
              campaignRecipientId: rec.id,
            },
          },
          select: { id: true, purpose: true, status: true },
        });
        await tx.messageEvent.create({
          data: {
            tenantId: jobData.tenantId,
            messageId: msg.id,
            previousStatus: null,
            eventType: MessageStatus.QUEUED,
            source: 'campaign_dispatch',
          },
        });
      }

      const linked = await tx.campaignRecipient.updateMany({
        where: {
          id: rec.id,
          tenantId: jobData.tenantId,
          campaignId: jobData.campaignId,
          status: CampaignRecipientStatus.QUEUED,
          messageId: null,
        },
        data: {
          status: CampaignRecipientStatus.PROCESSING,
          messageId: msg.id,
        },
      });
      if (linked.count === 1 && msg.status === MessageStatus.QUEUED) {
        messagesToEnqueue.push({ messageId: msg.id, purpose: msg.purpose });
      }
    }

    const hasMore = batch.length === batchSize;
    const lastId = batch.length > 0 ? batch[batch.length - 1]!.id : null;

    if (hasMore && lastId) {
      await tx.campaign.update({
        where: { id: locked.id },
        data: {
          dispatchOwnerId: null,
          dispatchLeaseExpiresAt: new Date(Date.now() + leaseDurationMs),
        },
      });
      return {
        outcome: 'sent_more' as const,
        messagesToEnqueue,
        skippedCount,
        nextCursorId: lastId,
      };
    }

    await tx.campaign.update({
      where: { id: locked.id },
      data: {
        dispatchOwnerId: null,
        dispatchLeaseExpiresAt: null,
      },
    });
    await tryFinalizeCampaignCompletionTx(tx, jobData.tenantId, jobData.campaignId);

    return {
      outcome: 'send_batch_dispatched' as const,
      messagesToEnqueue,
      skippedCount,
      nextCursorId: null as string | null,
    };
  });

  // Post-commit: enqueue outbound messages (Redis failure safely falls back to Phase 8 recovery)
  for (const item of txResult.messagesToEnqueue) {
    try {
      await outboundDispatcher.enqueue(
        {
          messageId: item.messageId,
          tenantId: jobData.tenantId,
          purpose: item.purpose,
        },
        { jobId: `out-msg-${item.messageId}` },
      );
      await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
        await tx.message.updateMany({
          where: { id: item.messageId, tenantId: jobData.tenantId, dispatchedAt: null },
          data: { dispatchedAt: new Date() },
        });
      });
    } catch (err) {
      logger.warn(
        {
          tenantId: jobData.tenantId,
          campaignId: jobData.campaignId,
          messageId: item.messageId,
          errName: err instanceof Error ? err.name : 'UnknownError',
        },
        'Failed to enqueue campaign outbound message; awaiting Phase 8 recovery',
      );
    }
  }

  if (txResult.outcome === 'sent_more' && txResult.nextCursorId && continuationDispatcher) {
    await hooks?.onBeforeContinuationEnqueue?.();
    await continuationDispatcher.enqueue(
      {
        campaignId: jobData.campaignId,
        tenantId: jobData.tenantId,
        dispatchGeneration: jobData.dispatchGeneration,
        sendCursorId: txResult.nextCursorId,
        batchSize,
        trigger: 'send_continuation',
      },
      {
        jobId: buildWorkerCampaignDispatchJobId(
          jobData.campaignId,
          jobData.dispatchGeneration,
          null,
          txResult.nextCursorId,
          true,
        ),
      },
    );
  }

  return {
    outcome: txResult.outcome,
    preparedCount: txResult.messagesToEnqueue.length,
    skippedCount: txResult.skippedCount,
    nextCursorId: txResult.nextCursorId,
  };
}
