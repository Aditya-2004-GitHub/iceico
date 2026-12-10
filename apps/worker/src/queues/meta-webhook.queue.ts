import { UnrecoverableError, Worker, type ConnectionOptions } from 'bullmq';
import {
  ConsentStatus,
  ConversationStatus,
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
import {
  buildWorkerMessagePreview,
  buildWorkerOutboxCreateInput,
  type WorkerOutboxRecord,
  type WorkerRealtimePublisher,
} from '../realtime/outbox-publisher.js';
import { runWithWorkerTenantContext } from './bootstrap.queue.js';
import { syncCampaignRecipientFromMessageOutcome } from './campaign-recipient-sync.js';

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
  realtimePublisher?: WorkerRealtimePublisher,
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

  const outboxEvents = await runWithWorkerTenantContext(db, tenantId, async (tx) => {
    const events: WorkerOutboxRecord[] = [];
    let message = await tx.message.findFirst({
      where: { metaMessageId, tenantId },
      select: { id: true, status: true, conversationId: true, metaMessageId: true },
    });

    const opaqueId =
      typeof st['biz_opaque_callback_data'] === 'string'
        ? st['biz_opaque_callback_data'].trim()
        : '';
    if (
      !message &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(opaqueId)
    ) {
      message = await tx.message.findFirst({
        where: { id: opaqueId, tenantId },
        select: { id: true, status: true, conversationId: true, metaMessageId: true },
      });
    }

    if (!message) {
      logger.info(
        { tenantId, metaMessageId, nextStatus },
        'No matching tenant message found for Meta status webhook',
      );
      return events;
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
        return events;
      }
      throw err;
    }

    const currentRank = STATUS_RANK[message.status] ?? -1;
    const nextRank = STATUS_RANK[nextStatus] ?? -1;

    // Monotonic progression: never regress READ -> DELIVERED/SENT; FAILED only before DELIVERED;
    // UNKNOWN resolves forward to SENT/DELIVERED/READ/FAILED.
    const shouldAdvance =
      message.status === MessageStatus.UNKNOWN
        ? true
        : nextStatus === MessageStatus.FAILED
          ? currentRank < STATUS_RANK[MessageStatus.DELIVERED] &&
            message.status !== MessageStatus.FAILED
          : nextRank > currentRank;

    if (!shouldAdvance) {
      return events;
    }

    const updatedMsg = await tx.message.update({
      where: { id: message.id },
      data: {
        status: nextStatus,
        ...(message.metaMessageId === null ? { metaMessageId } : {}),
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
      select: {
        id: true,
        conversationId: true,
        status: true,
        updatedAt: true,
        sentAt: true,
        deliveredAt: true,
        readAt: true,
        failedAt: true,
        failureCode: true,
        failureMessage: true,
      },
    });

    await syncCampaignRecipientFromMessageOutcome(tx, tenantId, updatedMsg.id, nextStatus, {
      timestamp: providerTs,
      ...(nextStatus === MessageStatus.FAILED
        ? {
            errorCode: updatedMsg.failureCode,
            failureMessage: updatedMsg.failureMessage,
          }
        : { errorCode: null, failureMessage: null }),
    });

    events.push(
      await tx.outboxEvent.create({
        data: buildWorkerOutboxCreateInput(tenantId, 'message.status.updated', updatedMsg.id, {
          conversationId: updatedMsg.conversationId,
          messageId: updatedMsg.id,
          status: updatedMsg.status,
          updatedAt: (updatedMsg.updatedAt ?? providerTs).toISOString(),
          sentAt: updatedMsg.sentAt?.toISOString() ?? null,
          deliveredAt: updatedMsg.deliveredAt?.toISOString() ?? null,
          readAt: updatedMsg.readAt?.toISOString() ?? null,
          failedAt: updatedMsg.failedAt?.toISOString() ?? null,
          failureCode: updatedMsg.failureCode,
          failureMessage: updatedMsg.failureMessage,
        }),
      }),
    );

    return events;
  });

  if (realtimePublisher && outboxEvents.length > 0) {
    await realtimePublisher.publishOutboxEvents(tenantId, outboxEvents);
  }
}

async function applyInboundMessageWebhook(
  db: DatabaseService,
  tenantId: string,
  payload: Record<string, unknown>,
  realtimePublisher?: WorkerRealtimePublisher,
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
  const textObj = msg['text'] as Record<string, unknown> | undefined;
  const preview = buildWorkerMessagePreview(
    msgType,
    typeof textObj?.['body'] === 'string' ? textObj['body'] : '',
  );

  const outboxEvents = await runWithWorkerTenantContext(db, tenantId, async (tx) => {
    const events: WorkerOutboxRecord[] = [];
    const existingMsg = await tx.message.findFirst({
      where: { metaMessageId, tenantId },
      select: { id: true },
    });
    if (existingMsg) {
      return events;
    }

    const phone = await tx.phoneNumber.findFirst({
      where: { tenantId, metaPhoneNumberId },
      select: { id: true, wabaId: true, displayPhoneNumber: true },
    });
    if (!phone) {
      return events;
    }

    let contact = await tx.contact.findFirst({
      where: { tenantId, phoneE164 },
      select: { id: true, name: true, phoneE164: true, email: true, consentStatus: true },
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
          select: { id: true, name: true, phoneE164: true, email: true, consentStatus: true },
        });
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          contact = await tx.contact.findFirstOrThrow({
            where: { tenantId, phoneE164 },
            select: { id: true, name: true, phoneE164: true, email: true, consentStatus: true },
          });
        } else {
          throw err;
        }
      }
    }

    const existingConv = await tx.conversation.findUnique({
      where: {
        tenantId_phoneNumberId_contactId: {
          tenantId,
          phoneNumberId: phone.id,
          contactId: contact.id,
        },
      },
      select: { id: true },
    });

    const conversation = await tx.conversation.upsert({
      where: {
        tenantId_phoneNumberId_contactId: {
          tenantId,
          phoneNumberId: phone.id,
          contactId: contact.id,
        },
      },
      update: {},
      create: {
        tenantId,
        phoneNumberId: phone.id,
        contactId: contact.id,
        lastMessageAt: receivedAt,
        lastMessagePreview: preview,
        unreadCount: 0,
        status: ConversationStatus.OPEN,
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
      });

      const updatedConv = await tx.conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt: receivedAt,
          lastMessagePreview: preview,
          unreadCount: { increment: 1 },
          status: ConversationStatus.OPEN,
          closedAt: null,
        },
        include: {
          assignee: {
            include: { user: { select: { id: true, name: true, email: true } } },
          },
        },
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

      const conversationDto = {
        id: updatedConv.id,
        tenantId: updatedConv.tenantId,
        phoneNumberId: updatedConv.phoneNumberId,
        displayPhoneNumber: phone.displayPhoneNumber,
        contactId: contact.id,
        contactName: contact.name,
        contactPhoneE164: contact.phoneE164,
        contactEmail: contact.email,
        contactConsentStatus: contact.consentStatus,
        status: updatedConv.status,
        assignedUserId: updatedConv.assignedUserId,
        assignedUserName: updatedConv.assignee?.user.name ?? null,
        assignedUserEmail: updatedConv.assignee?.user.email ?? null,
        unreadCount: updatedConv.unreadCount,
        lastMessagePreview: updatedConv.lastMessagePreview,
        lastMessageAt: updatedConv.lastMessageAt?.toISOString() ?? null,
        closedAt: updatedConv.closedAt?.toISOString() ?? null,
        createdAt: updatedConv.createdAt.toISOString(),
        updatedAt: updatedConv.updatedAt.toISOString(),
      };

      const messageDto = {
        id: created.id,
        tenantId: created.tenantId,
        conversationId: created.conversationId,
        wabaId: created.wabaId,
        phoneNumberId: created.phoneNumberId,
        displayPhoneNumber: phone.displayPhoneNumber,
        contactId: created.contactId,
        contactName: contact.name,
        contactPhoneE164: contact.phoneE164,
        direction: created.direction,
        type: created.type,
        status: created.status,
        purpose: created.purpose,
        templateId: created.templateId,
        templateName: created.templateName,
        templateLanguage: created.templateLanguage,
        metaMessageId: created.metaMessageId,
        idempotencyKey: created.idempotencyKey,
        failureCode: created.failureCode,
        failureMessage: created.failureMessage,
        attemptCount: created.attemptCount,
        payload: msg,
        dispatchedAt: null,
        sentAt: null,
        deliveredAt: created.deliveredAt?.toISOString() ?? null,
        readAt: null,
        failedAt: null,
        cancelledAt: null,
        createdAt: created.createdAt.toISOString(),
        updatedAt: created.updatedAt.toISOString(),
      };

      events.push(
        await tx.outboxEvent.create({
          data: buildWorkerOutboxCreateInput(
            tenantId,
            existingConv ? 'conversation.updated' : 'conversation.created',
            conversation.id,
            { conversation: conversationDto },
          ),
        }),
      );
      events.push(
        await tx.outboxEvent.create({
          data: buildWorkerOutboxCreateInput(
            tenantId,
            'conversation.unread.updated',
            conversation.id,
            { conversationId: updatedConv.id, unreadCount: updatedConv.unreadCount },
          ),
        }),
      );
      events.push(
        await tx.outboxEvent.create({
          data: buildWorkerOutboxCreateInput(tenantId, 'message.created', created.id, {
            conversationId: conversation.id,
            message: messageDto,
          }),
        }),
      );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return events;
      }
      throw err;
    }

    return events;
  });

  if (realtimePublisher && outboxEvents.length > 0) {
    await realtimePublisher.publishOutboxEvents(tenantId, outboxEvents);
  }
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
    realtimePublisher?: WorkerRealtimePublisher;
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
      await applyInboundMessageWebhook(db, jobData.tenantId, payload, options?.realtimePublisher);
      await options?.hooks?.onMessage?.(claimed.id, jobData.tenantId);
      outcome = 'processed_message';
    } else if (kind === 'status') {
      await applyStatusWebhook(db, jobData.tenantId, payload, logger, options?.realtimePublisher);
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
  realtimePublisher?: WorkerRealtimePublisher,
): Worker<MetaWebhookJobPayload> {
  const worker = new Worker<MetaWebhookJobPayload>(
    QUEUE_NAMES.META_WEBHOOK_EVENTS,
    async (job) => {
      const maxAttempts = typeof job.opts.attempts === 'number' ? job.opts.attempts : 5;
      await processMetaWebhookJob(db, job.data, logger, { maxAttempts, realtimePublisher });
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
