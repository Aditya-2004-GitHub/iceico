import { UnrecoverableError, Worker, type ConnectionOptions } from 'bullmq';
import {
  ConsentStatus,
  type DatabaseService,
  MessageDirection,
  MessageStatus,
  MessageType,
  Prisma,
  WebhookEventStatus,
} from '@whatsapp-saas/database';
import { QUEUE_NAMES } from '@whatsapp-saas/shared-config';
import type { MetaWebhookJobPayload } from '@whatsapp-saas/shared-types';
import type { WorkerLogger } from '../logger.js';
import { runWithWorkerTenantContext } from './bootstrap.queue.js';

const STATUS_RANK: Record<MessageStatus, number> = {
  QUEUED: 0,
  PROCESSING: 1,
  ACCEPTED: 2,
  SENT: 3,
  DELIVERED: 4,
  READ: 5,
  FAILED: -1,
  CANCELLED: -1,
  UNKNOWN: -1,
};

function mapWebhookStatus(rawStatus: string): MessageStatus {
  const lower = rawStatus.trim().toLowerCase();
  if (lower === 'sent') return MessageStatus.SENT;
  if (lower === 'delivered') return MessageStatus.DELIVERED;
  if (lower === 'read') return MessageStatus.READ;
  if (lower === 'failed') return MessageStatus.FAILED;
  return MessageStatus.UNKNOWN;
}

function mapInboundMessageType(rawType: string): MessageType {
  const upper = rawType.trim().toUpperCase();
  if (upper === 'TEXT') return MessageType.TEXT;
  if (upper === 'IMAGE') return MessageType.IMAGE;
  if (upper === 'VIDEO') return MessageType.VIDEO;
  if (upper === 'DOCUMENT') return MessageType.DOCUMENT;
  if (upper === 'AUDIO') return MessageType.AUDIO;
  if (upper === 'INTERACTIVE' || upper === 'BUTTON') return MessageType.INTERACTIVE;
  return MessageType.UNKNOWN;
}

function parseMetaTimestamp(raw: unknown): Date {
  const num = Number(raw);
  if (Number.isFinite(num) && num > 0) {
    return new Date(num * 1000);
  }
  return new Date();
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

async function applyStatusWebhook(
  db: DatabaseService,
  tenantId: string,
  payload: Record<string, unknown>,
  logger: WorkerLogger,
): Promise<void> {
  const st = payload['status'] as Record<string, unknown>;
  const metaMessageId = typeof st['id'] === 'string' ? st['id'].trim() : '';
  const rawStatus = typeof st['status'] === 'string' ? st['status'].trim() : '';
  if (!metaMessageId || !rawStatus) {
    return;
  }

  const nextStatus = mapWebhookStatus(rawStatus);
  if (nextStatus === MessageStatus.UNKNOWN) {
    return;
  }

  const providerTs = parseMetaTimestamp(st['timestamp']);
  const tsKey =
    typeof st['timestamp'] === 'string' || typeof st['timestamp'] === 'number'
      ? String(st['timestamp'])
      : '';
  const providerEventId = `${metaMessageId}:${rawStatus.toLowerCase()}:${tsKey}`.slice(0, 128);
  const errors = Array.isArray(st['errors']) ? st['errors'] : [];
  const firstErr =
    typeof errors[0] === 'object' && errors[0] !== null
      ? (errors[0] as Record<string, unknown>)
      : null;

  await runWithWorkerTenantContext(db, tenantId, async (tx) => {
    const message = await tx.message.findFirst({
      where: { metaMessageId, tenantId },
      select: { id: true, status: true },
    });

    if (!message) {
      logger.info(
        { tenantId, metaMessageId, nextStatus },
        'No matching tenant message found for Meta status webhook',
      );
      return;
    }

    // Deduplicate provider status events via (tenant_id, provider_event_id)
    try {
      await tx.messageEvent.create({
        data: {
          tenantId,
          messageId: message.id,
          previousStatus: message.status,
          eventType: nextStatus,
          source: 'meta_webhook',
          providerEventId,
          providerTimestamp: providerTs,
          occurredAt: providerTs,
        },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return;
      }
      throw err;
    }

    const currentRank = STATUS_RANK[message.status] ?? -1;
    const nextRank = STATUS_RANK[nextStatus] ?? -1;

    // Monotonic progression: never regress READ -> DELIVERED/SENT; FAILED only before DELIVERED
    const shouldAdvance =
      nextStatus === MessageStatus.FAILED
        ? currentRank < STATUS_RANK[MessageStatus.DELIVERED] &&
          message.status !== MessageStatus.FAILED
        : nextRank > currentRank;

    if (!shouldAdvance) {
      return;
    }

    await tx.message.update({
      where: { id: message.id },
      data: {
        status: nextStatus,
        ...(nextStatus === MessageStatus.SENT ? { sentAt: providerTs } : {}),
        ...(nextStatus === MessageStatus.DELIVERED ? { deliveredAt: providerTs } : {}),
        ...(nextStatus === MessageStatus.READ ? { readAt: providerTs } : {}),
        ...(nextStatus === MessageStatus.FAILED
          ? {
              failedAt: providerTs,
              failureCode:
                firstErr?.['code'] !== undefined
                  ? String(firstErr['code']).slice(0, 64)
                  : 'META_FAILED',
              failureMessage:
                typeof firstErr?.['title'] === 'string'
                  ? firstErr['title'].slice(0, 480)
                  : 'Provider reported message delivery failure',
            }
          : {}),
      },
    });
  });
}

async function applyInboundMessageWebhook(
  db: DatabaseService,
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const msg = payload['message'] as Record<string, unknown>;
  const metaMessageId = typeof msg['id'] === 'string' ? msg['id'].trim() : '';
  const rawFrom = typeof msg['from'] === 'string' ? msg['from'].replace(/[^\d]/g, '') : '';
  const metaPhoneNumberId =
    typeof payload['phoneNumberId'] === 'string' ? payload['phoneNumberId'].trim() : '';

  if (!metaMessageId || !rawFrom || !metaPhoneNumberId) {
    return;
  }

  const phoneE164 = `+${rawFrom}`;
  const msgType = mapInboundMessageType(typeof msg['type'] === 'string' ? msg['type'] : 'unknown');
  const receivedAt = parseMetaTimestamp(msg['timestamp']);

  await runWithWorkerTenantContext(db, tenantId, async (tx) => {
    const existingMsg = await tx.message.findFirst({
      where: { metaMessageId, tenantId },
      select: { id: true },
    });
    if (existingMsg) {
      return;
    }

    const phone = await tx.phoneNumber.findFirst({
      where: { tenantId, metaPhoneNumberId },
      select: { id: true, wabaId: true },
    });
    if (!phone) {
      return;
    }

    let contact = await tx.contact.findFirst({
      where: { tenantId, phoneE164 },
      select: { id: true },
    });
    if (!contact) {
      try {
        contact = await tx.contact.create({
          data: {
            tenantId,
            phoneE164,
            source: 'whatsapp_inbound',
            consentStatus: ConsentStatus.UNKNOWN,
          },
          select: { id: true },
        });
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          contact = await tx.contact.findFirstOrThrow({
            where: { tenantId, phoneE164 },
            select: { id: true },
          });
        } else {
          throw err;
        }
      }
    }

    const conversation = await tx.conversation.upsert({
      where: {
        tenantId_phoneNumberId_contactId: {
          tenantId,
          phoneNumberId: phone.id,
          contactId: contact.id,
        },
      },
      update: { lastMessageAt: receivedAt },
      create: {
        tenantId,
        phoneNumberId: phone.id,
        contactId: contact.id,
        lastMessageAt: receivedAt,
      },
      select: { id: true },
    });

    try {
      const created = await tx.message.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          wabaId: phone.wabaId,
          phoneNumberId: phone.id,
          contactId: contact.id,
          direction: MessageDirection.INBOUND,
          type: msgType,
          status: MessageStatus.DELIVERED,
          purpose: 'whatsapp_inbound',
          metaMessageId,
          payloadJson: msg as Prisma.InputJsonValue,
          deliveredAt: receivedAt,
        },
        select: { id: true },
      });

      await tx.messageEvent.create({
        data: {
          tenantId,
          messageId: created.id,
          previousStatus: null,
          eventType: MessageStatus.DELIVERED,
          source: 'meta_webhook',
          providerEventId: `${metaMessageId}:inbound`,
          providerTimestamp: receivedAt,
          occurredAt: receivedAt,
        },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return;
      }
      throw err;
    }
  });
}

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
      await applyInboundMessageWebhook(db, jobData.tenantId, payload);
      await options?.hooks?.onMessage?.(claimed.id, jobData.tenantId);
      outcome = 'processed_message';
    } else if (kind === 'status') {
      await applyStatusWebhook(db, jobData.tenantId, payload, logger);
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
