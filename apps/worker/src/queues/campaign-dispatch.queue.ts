import { randomUUID } from 'node:crypto';
import { Queue, Worker, type ConnectionOptions } from 'bullmq';
import {
  CampaignMaterializationStatus,
  CampaignRecipientStatus,
  CampaignStatus,
  ConsentStatus,
  ConversationStatus,
  type DatabaseService,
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
    closeQueue: async () => {
      await continuationQueue.close();
    },
  };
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
