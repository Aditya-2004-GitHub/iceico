import { UnrecoverableError, Worker, type ConnectionOptions } from 'bullmq';
import { type DatabaseService, WebhookEventStatus } from '@whatsapp-saas/database';
import { QUEUE_NAMES } from '@whatsapp-saas/shared-config';
import type { MetaWebhookJobPayload } from '@whatsapp-saas/shared-types';
import type { WorkerLogger } from '../logger.js';
import { runWithWorkerTenantContext } from './bootstrap.queue.js';

export type MetaWebhookProcessOutcome =
  'processed_message' | 'processed_status' | 'processed_other' | 'skipped_idempotent';

export interface MetaWebhookProcessorHooks {
  onMessage?: (eventId: string, tenantId: string) => Promise<void>;
  onStatus?: (eventId: string, tenantId: string) => Promise<void>;
  onOther?: (eventId: string, tenantId: string) => Promise<void>;
}

function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : 'Unknown worker processing error';
  return raw.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]').slice(0, 400);
}

export async function processMetaWebhookJob(
  db: DatabaseService,
  jobData: MetaWebhookJobPayload,
  logger: WorkerLogger,
  options?: {
    maxAttempts?: number;
    hooks?: MetaWebhookProcessorHooks;
  },
): Promise<{ outcome: MetaWebhookProcessOutcome }> {
  const maxAttempts = options?.maxAttempts ?? 5;

  const claimed = await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
    const updated = await tx.webhookEvent.updateMany({
      where: {
        id: jobData.webhookEventId,
        tenantId: jobData.tenantId,
        status: { in: [WebhookEventStatus.PENDING, WebhookEventStatus.FAILED] },
      },
      data: {
        status: WebhookEventStatus.PROCESSING,
        attemptCount: { increment: 1 },
        processingStartedAt: new Date(),
      },
    });

    if (updated.count !== 1) {
      return null;
    }

    return tx.webhookEvent.findUniqueOrThrow({
      where: { id: jobData.webhookEventId },
      select: {
        id: true,
        tenantId: true,
        eventType: true,
        attemptCount: true,
        payloadJson: true,
      },
    });
  });

  if (!claimed) {
    logger.info(
      { webhookEventId: jobData.webhookEventId, tenantId: jobData.tenantId },
      'Skipping duplicate or already-handled Meta webhook job',
    );
    return { outcome: 'skipped_idempotent' };
  }

  const payload =
    typeof claimed.payloadJson === 'object' &&
    claimed.payloadJson !== null &&
    !Array.isArray(claimed.payloadJson)
      ? (claimed.payloadJson as Record<string, unknown>)
      : null;

  const kind = typeof payload?.['kind'] === 'string' ? payload['kind'] : null;

  if (
    !payload ||
    !kind ||
    (kind === 'message' && typeof payload['message'] !== 'object') ||
    (kind === 'status' && typeof payload['status'] !== 'object')
  ) {
    await runWithWorkerTenantContext(db, jobData.tenantId, (tx) =>
      tx.webhookEvent.update({
        where: { id: claimed.id },
        data: {
          status: WebhookEventStatus.DEAD_LETTER,
          processingStartedAt: null,
          lastError: 'Permanent error: invalid persisted webhook payload structure',
        },
      }),
    );
    throw new UnrecoverableError('Invalid persisted webhook payload structure');
  }

  try {
    let outcome: MetaWebhookProcessOutcome = 'processed_other';

    if (kind === 'message') {
      await options?.hooks?.onMessage?.(claimed.id, jobData.tenantId);
      outcome = 'processed_message';
    } else if (kind === 'status') {
      await options?.hooks?.onStatus?.(claimed.id, jobData.tenantId);
      outcome = 'processed_status';
    } else {
      await options?.hooks?.onOther?.(claimed.id, jobData.tenantId);
      outcome = 'processed_other';
    }

    await runWithWorkerTenantContext(db, jobData.tenantId, (tx) =>
      tx.webhookEvent.update({
        where: { id: claimed.id },
        data: {
          status: WebhookEventStatus.PROCESSED,
          processedAt: new Date(),
          processingStartedAt: null,
          lastError: null,
        },
      }),
    );

    logger.info(
      {
        webhookEventId: claimed.id,
        tenantId: jobData.tenantId,
        eventType: claimed.eventType,
        outcome,
        attemptCount: claimed.attemptCount,
      },
      'Processed Meta webhook event',
    );

    return { outcome };
  } catch (err) {
    const isUnrecoverable = err instanceof UnrecoverableError;
    const exhausted = isUnrecoverable || claimed.attemptCount >= maxAttempts;

    await runWithWorkerTenantContext(db, jobData.tenantId, (tx) =>
      tx.webhookEvent.update({
        where: { id: claimed.id },
        data: {
          status: exhausted ? WebhookEventStatus.DEAD_LETTER : WebhookEventStatus.FAILED,
          processingStartedAt: null,
          lastError: sanitizeErrorMessage(err),
        },
      }),
    );

    logger.warn(
      {
        webhookEventId: claimed.id,
        tenantId: jobData.tenantId,
        eventType: claimed.eventType,
        attemptCount: claimed.attemptCount,
        exhausted,
      },
      'Meta webhook event processing failed',
    );

    throw err;
  }
}

export function registerMetaWebhookWorker(
  connection: ConnectionOptions,
  db: DatabaseService,
  concurrency: number,
  logger: WorkerLogger,
): Worker<MetaWebhookJobPayload> {
  const worker = new Worker<MetaWebhookJobPayload>(
    QUEUE_NAMES.META_WEBHOOK_EVENTS,
    async (job) => {
      const maxAttempts = typeof job.opts.attempts === 'number' ? job.opts.attempts : 5;
      await processMetaWebhookJob(db, job.data, logger, { maxAttempts });
    },
    {
      connection,
      concurrency,
    },
  );

  worker.on('error', (err) => {
    logger.error({ err, queue: QUEUE_NAMES.META_WEBHOOK_EVENTS }, 'Meta webhook worker error');
  });

  return worker;
}
