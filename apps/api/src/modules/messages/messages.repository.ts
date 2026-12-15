import {
  CampaignRecipientStatus,
  CampaignStatus,
  ConsentStatus,
  ConversationStatus,
  type DatabaseService,
  MediaType,
  MessageDirection,
  MessageStatus,
  MessageType,
  PhoneNumberStatus,
  Prisma,
  TemplateStatus,
  WabaStatus,
} from '@whatsapp-saas/database';
import type {
  CursorPaginatedResultDto,
  MessageDto,
  MessageEventDto,
  QuotedMessagePreviewDto,
} from '@whatsapp-saas/shared-types';
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../common/errors/app-error.js';
import type { AppLogger } from '../../common/logger/logger.js';
import {
  buildMessagePreview,
  buildOutboxCreateInput,
  type OutboxEventRecord,
} from '../../realtime/realtime.events.js';
import type { OutboundMessageDispatcher } from './messages.dispatcher.js';
import type {
  ListMessagesQueryDto,
  SendMediaMessageDto,
  SendTemplateMessageDto,
  SendTextMessageDto,
} from './messages.schema.js';
import { lockActiveMediaAssetForAttachment } from '../media/media.repository.js';
import {
  canAdvanceCampaignRecipientStatus,
  CONSENT_RECORD_ORDER_BY,
  MARKETING_CONSENT_PURPOSES,
  resolveEffectiveMarketingConsent,
  resolveEffectiveTransactionalConsent,
  TRANSACTIONAL_CONSENT_PURPOSES,
} from '@whatsapp-saas/shared-utils';

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

function sanitizeJsonRecord(json: Prisma.JsonValue): Record<string, unknown> {
  if (typeof json === 'object' && json !== null && !Array.isArray(json)) {
    return json as Record<string, unknown>;
  }
  return {};
}

const REPLY_TO_MESSAGE_SELECT = {
  id: true,
  metaMessageId: true,
  direction: true,
  type: true,
  caption: true,
  templateName: true,
  payloadJson: true,
  mediaAssetId: true,
  contact: { select: { name: true, phoneE164: true } },
} as const;

const MESSAGE_WITH_CONTACT_INCLUDE = {
  contact: { select: { id: true, name: true, phoneE164: true } },
  replyToMessage: { select: REPLY_TO_MESSAGE_SELECT },
} as const;

type QuotedMessageRow = {
  id: string;
  metaMessageId: string | null;
  direction: MessageDirection;
  type: MessageType;
  caption: string | null;
  templateName: string | null;
  payloadJson: Prisma.JsonValue;
  mediaAssetId: string | null;
  contact: { name: string | null; phoneE164: string } | null;
};

type MessageWithContact = Prisma.MessageGetPayload<{
  include: {
    contact: { select: { id: true; name: true; phoneE164: true } };
  };
}> & {
  replyToMessage?: QuotedMessageRow | null;
};

function extractQuotedTextPreview(
  type: MessageType,
  templateName: string | null,
  caption: string | null,
  payloadJson: Prisma.JsonValue,
): string | null {
  if (type === MessageType.TEMPLATE) {
    return `[Template] ${templateName ?? 'Template message'}`;
  }
  if (caption && caption.trim().length > 0) {
    return caption.trim().slice(0, 160);
  }
  const payload = sanitizeJsonRecord(payloadJson);
  if (typeof payload['body'] === 'string' && payload['body'].trim().length > 0) {
    return payload['body'].trim().slice(0, 160);
  }
  const textObj = payload['text'] as Record<string, unknown> | undefined;
  if (textObj && typeof textObj['body'] === 'string' && textObj['body'].trim().length > 0) {
    return textObj['body'].trim().slice(0, 160);
  }
  if (typeof payload['caption'] === 'string' && payload['caption'].trim().length > 0) {
    return payload['caption'].trim().slice(0, 160);
  }
  return null;
}

function mapQuotedMessagePreview(row: QuotedMessageRow): QuotedMessagePreviewDto {
  const senderName =
    row.direction === MessageDirection.OUTBOUND
      ? 'You'
      : row.contact?.name?.trim() || row.contact?.phoneE164 || 'Customer';
  return {
    id: row.id,
    metaMessageId: row.metaMessageId,
    direction: row.direction,
    type: row.type,
    senderName,
    textPreview: extractQuotedTextPreview(row.type, row.templateName, row.caption, row.payloadJson),
    mediaAssetId: row.mediaAssetId ?? null,
    caption: row.caption ?? null,
  };
}

function mapMessageDto(row: MessageWithContact): MessageDto {
  return {
    id: row.id,
    conversationId: row.conversationId,
    wabaId: row.wabaId,
    phoneNumberId: row.phoneNumberId,
    contactId: row.contactId,
    contactName: row.contact?.name ?? null,
    contactPhoneE164: row.contact?.phoneE164 ?? null,
    direction: row.direction,
    type: row.type,
    status: row.status,
    purpose: row.purpose,
    templateId: row.templateId,
    templateName: row.templateName,
    templateLanguage: row.templateLanguage,
    mediaAssetId: row.mediaAssetId,
    caption: row.caption,
    replyToMessageId: row.replyToMessageId ?? null,
    replyToMetaMessageId: row.replyToMetaMessageId ?? null,
    replyToMessage: row.replyToMessage ? mapQuotedMessagePreview(row.replyToMessage) : null,
    metaMessageId: row.metaMessageId,
    idempotencyKey: row.idempotencyKey,
    failureCode: row.failureCode,
    failureMessage: row.failureMessage,
    attemptCount: row.attemptCount,
    payload: sanitizeJsonRecord(row.payloadJson),
    sentAt: row.sentAt ? row.sentAt.toISOString() : null,
    deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
    readAt: row.readAt ? row.readAt.toISOString() : null,
    failedAt: row.failedAt ? row.failedAt.toISOString() : null,
    cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapMessageEventDto(row: {
  id: string;
  messageId: string;
  previousStatus: MessageStatus | null;
  eventType: MessageStatus;
  source: string;
  providerEventId: string | null;
  providerTimestamp: Date | null;
  occurredAt: Date;
  createdAt: Date;
}): MessageEventDto {
  return {
    id: row.id,
    messageId: row.messageId,
    previousStatus: row.previousStatus,
    eventType: row.eventType,
    source: row.source,
    providerEventId: row.providerEventId,
    providerTimestamp: row.providerTimestamp ? row.providerTimestamp.toISOString() : null,
    occurredAt: row.occurredAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

export function inferPurposeFromCategory(
  category: string,
): 'whatsapp_marketing' | 'whatsapp_transactional' | 'whatsapp_utility' {
  const upper = category.trim().toUpperCase();
  if (upper === 'MARKETING') return 'whatsapp_marketing';
  if (upper === 'AUTHENTICATION') return 'whatsapp_transactional';
  return 'whatsapp_utility';
}

export function evaluateOutboundConsent(params: {
  purpose: string;
  contactConsentStatus: ConsentStatus;
  consentRecords: Array<{ purpose: string; status: ConsentStatus }>;
}): void {
  if (params.purpose === 'whatsapp_marketing') {
    const effective = resolveEffectiveMarketingConsent(
      params.contactConsentStatus,
      params.consentRecords,
    );
    if (effective === ConsentStatus.OPTED_OUT) {
      throw new AppError(
        422,
        'RECIPIENT_OPTED_OUT',
        'Recipient has opted out of marketing messages',
      );
    }
    if (effective !== ConsentStatus.OPTED_IN) {
      throw new AppError(
        422,
        'CONSENT_REQUIRED',
        'Explicit opt-in consent is required for marketing messages',
      );
    }
    return;
  }

  const latestTransactionalStatus = resolveEffectiveTransactionalConsent(params.consentRecords);
  if (latestTransactionalStatus === ConsentStatus.OPTED_OUT) {
    throw new AppError(
      422,
      'RECIPIENT_OPTED_OUT',
      'Recipient has opted out of transactional/utility messages',
    );
  }
}

export class MessagesRepository {
  constructor(private readonly db: DatabaseService) {}

  private async resolveReplyTargetTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    contactId: string,
    replyToMessageId?: string,
  ): Promise<{ replyToMessageId: string; replyToMetaMessageId: string } | null> {
    if (!replyToMessageId) {
      return null;
    }
    const target = await tx.message.findFirst({
      where: { id: replyToMessageId, tenantId },
      select: { id: true, contactId: true, metaMessageId: true },
    });
    if (!target) {
      throw new NotFoundError('Reply target message not found in this workspace');
    }
    if (target.contactId !== contactId) {
      throw new AppError(
        422,
        'REPLY_TARGET_CONTACT_MISMATCH',
        'Reply target message does not belong to this contact',
      );
    }
    if (!target.metaMessageId || !target.metaMessageId.trim()) {
      throw new AppError(
        422,
        'REPLY_TARGET_MISSING_WAMID',
        'Cannot quote a message that does not have a WhatsApp message ID yet',
      );
    }
    return {
      replyToMessageId: target.id,
      replyToMetaMessageId: target.metaMessageId.trim(),
    };
  }

  private async assertAssignedConversationForSend(
    tx: Prisma.TransactionClient,
    tenantId: string,
    userId: string,
    contactId: string,
    phoneNumberId: string,
    canSendToUnassigned: boolean,
  ): Promise<void> {
    if (canSendToUnassigned) return;
    const assigned = await tx.conversation.findFirst({
      where: {
        tenantId,
        contactId,
        phoneNumberId,
        assignedUserId: userId,
      },
      select: { id: true },
    });
    if (!assigned) {
      throw new ForbiddenError(
        'You can only send messages in conversations assigned to you',
        'CONVERSATION_ACCESS_DENIED',
      );
    }
  }

  async createOutboundTextMessage(params: {
    tenantId: string;
    userId: string;
    dto: SendTextMessageDto;
    idempotencyKey?: string;
    ip?: string;
    canSendToUnassigned?: boolean;
  }): Promise<{
    message: MessageDto;
    idempotent: boolean;
    realtimeOutboxEvents?: OutboxEventRecord[];
  }> {
    const key = params.idempotencyKey ?? params.dto.idempotencyKey ?? null;

    try {
      return await this.db.withTenantAndUserContext(params.tenantId, params.userId, async (tx) => {
        if (key) {
          const existing = await tx.message.findFirst({
            where: { tenantId: params.tenantId, idempotencyKey: key },
            include: { contact: { select: { id: true, name: true, phoneE164: true } } },
          });
          if (existing) {
            return { message: mapMessageDto(existing), idempotent: true };
          }
        }

        const relevantPurposes =
          params.dto.purpose === 'whatsapp_marketing'
            ? [...MARKETING_CONSENT_PURPOSES]
            : [...TRANSACTIONAL_CONSENT_PURPOSES];
        const contact = await tx.contact.findFirst({
          where: { id: params.dto.contactId, tenantId: params.tenantId, deletedAt: null },
          include: {
            consentRecords: {
              where: { purpose: { in: relevantPurposes } },
              orderBy: CONSENT_RECORD_ORDER_BY,
              take: 1,
              select: { purpose: true, status: true },
            },
          },
        });
        if (!contact) {
          throw new NotFoundError('Contact not found in this workspace');
        }

        evaluateOutboundConsent({
          purpose: params.dto.purpose,
          contactConsentStatus: contact.consentStatus,
          consentRecords: contact.consentRecords,
        });

        const phone = params.dto.phoneNumberId
          ? await tx.phoneNumber.findFirst({
              where: { id: params.dto.phoneNumberId, tenantId: params.tenantId },
              include: { waba: { select: { id: true, status: true } } },
            })
          : await tx.phoneNumber.findFirst({
              where: { tenantId: params.tenantId, status: PhoneNumberStatus.CONNECTED },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              include: { waba: { select: { id: true, status: true } } },
            });

        if (!phone) {
          throw new NotFoundError('Connected sending phone number not found for this workspace');
        }
        if (
          phone.status !== PhoneNumberStatus.CONNECTED ||
          phone.waba.status !== WabaStatus.CONNECTED
        ) {
          throw new AppError(
            422,
            'PHONE_NUMBER_NOT_CONNECTED',
            'Sending phone number or WABA is not connected',
          );
        }

        await this.assertAssignedConversationForSend(
          tx,
          params.tenantId,
          params.userId,
          contact.id,
          phone.id,
          params.canSendToUnassigned ?? true,
        );

        const now = new Date();
        const preview = buildMessagePreview(MessageType.TEXT, { body: params.dto.body });
        const conversation = await tx.conversation.upsert({
          where: {
            tenantId_phoneNumberId_contactId: {
              tenantId: params.tenantId,
              phoneNumberId: phone.id,
              contactId: contact.id,
            },
          },
          update: {
            lastMessageAt: now,
            lastMessagePreview: preview,
            status: ConversationStatus.OPEN,
            closedAt: null,
          },
          create: {
            tenantId: params.tenantId,
            phoneNumberId: phone.id,
            contactId: contact.id,
            lastMessageAt: now,
            lastMessagePreview: preview,
          },
          select: { id: true },
        });

        const replyTarget = await this.resolveReplyTargetTx(
          tx,
          params.tenantId,
          contact.id,
          params.dto.replyToMessageId,
        );

        const created = await tx.message.create({
          data: {
            tenantId: params.tenantId,
            conversationId: conversation.id,
            wabaId: phone.wabaId,
            phoneNumberId: phone.id,
            contactId: contact.id,
            direction: MessageDirection.OUTBOUND,
            type: MessageType.TEXT,
            status: MessageStatus.QUEUED,
            purpose: params.dto.purpose,
            ...(replyTarget
              ? {
                  replyToMessageId: replyTarget.replyToMessageId,
                  replyToMetaMessageId: replyTarget.replyToMetaMessageId,
                }
              : {}),
            idempotencyKey: key,
            payloadJson: {
              body: params.dto.body,
              previewUrl: Boolean(params.dto.previewUrl),
            } as Prisma.InputJsonValue,
          },
          include: MESSAGE_WITH_CONTACT_INCLUDE,
        });

        await tx.messageEvent.create({
          data: {
            tenantId: params.tenantId,
            messageId: created.id,
            previousStatus: null,
            eventType: MessageStatus.QUEUED,
            source: 'api',
          },
        });

        await tx.outboxEvent.create({
          data: {
            tenantId: params.tenantId,
            eventType: 'message.outbound.queued',
            aggregateId: created.id,
            payloadJson: {
              messageId: created.id,
              purpose: created.purpose,
              type: created.type,
            } as Prisma.InputJsonValue,
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId: params.tenantId,
            actorUserId: params.userId,
            action: 'message.outbound.queued',
            resourceType: 'message',
            resourceId: created.id,
            ip: params.ip ?? null,
            metadataJson: {
              type: created.type,
              purpose: created.purpose,
              contactId: contact.id,
              phoneNumberId: phone.id,
            },
          },
        });

        const messageDto = mapMessageDto(created);
        const realtimeOutboxEvents: OutboxEventRecord[] = [
          await tx.outboxEvent.create({
            data: buildOutboxCreateInput(params.tenantId, 'message.created', messageDto.id, {
              conversationId: conversation.id,
              message: messageDto,
            }),
          }),
          await tx.outboxEvent.create({
            data: buildOutboxCreateInput(params.tenantId, 'conversation.updated', conversation.id, {
              conversationId: conversation.id,
              lastMessagePreview: preview,
              lastMessageAt: now.toISOString(),
              status: 'OPEN',
            }),
          }),
        ];

        return { message: messageDto, idempotent: false, realtimeOutboxEvents };
      });
    } catch (error) {
      if (key && isUniqueConstraintError(error)) {
        const existing = await this.db.withTenantAndUserContext(
          params.tenantId,
          params.userId,
          (tx) =>
            tx.message.findFirst({
              where: { tenantId: params.tenantId, idempotencyKey: key },
              include: { contact: { select: { id: true, name: true, phoneE164: true } } },
            }),
        );
        if (existing) {
          return { message: mapMessageDto(existing), idempotent: true };
        }
      }
      throw error;
    }
  }

  async createOutboundMediaMessage(params: {
    tenantId: string;
    userId: string;
    dto: SendMediaMessageDto;
    idempotencyKey?: string;
    ip?: string;
    canSendToUnassigned?: boolean;
  }): Promise<{
    message: MessageDto;
    idempotent: boolean;
    realtimeOutboxEvents?: OutboxEventRecord[];
  }> {
    const key = params.idempotencyKey ?? params.dto.idempotencyKey ?? null;
    const normalizedCaption = params.dto.caption?.trim() || null;

    try {
      return await this.db.withTenantAndUserContext(params.tenantId, params.userId, async (tx) => {
        if (key) {
          const existing = await tx.message.findFirst({
            where: { tenantId: params.tenantId, idempotencyKey: key },
            include: { contact: { select: { id: true, name: true, phoneE164: true } } },
          });
          if (existing) {
            return { message: mapMessageDto(existing), idempotent: true };
          }
        }

        const relevantPurposes =
          params.dto.purpose === 'whatsapp_marketing'
            ? [...MARKETING_CONSENT_PURPOSES]
            : [...TRANSACTIONAL_CONSENT_PURPOSES];
        const contact = await tx.contact.findFirst({
          where: { id: params.dto.contactId, tenantId: params.tenantId, deletedAt: null },
          include: {
            consentRecords: {
              where: { purpose: { in: relevantPurposes } },
              orderBy: CONSENT_RECORD_ORDER_BY,
              take: 1,
              select: { purpose: true, status: true },
            },
          },
        });
        if (!contact) {
          throw new NotFoundError('Contact not found in this workspace');
        }

        evaluateOutboundConsent({
          purpose: params.dto.purpose,
          contactConsentStatus: contact.consentStatus,
          consentRecords: contact.consentRecords,
        });

        const phone = params.dto.phoneNumberId
          ? await tx.phoneNumber.findFirst({
              where: { id: params.dto.phoneNumberId, tenantId: params.tenantId },
              include: { waba: { select: { id: true, status: true } } },
            })
          : await tx.phoneNumber.findFirst({
              where: { tenantId: params.tenantId, status: PhoneNumberStatus.CONNECTED },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              include: { waba: { select: { id: true, status: true } } },
            });

        if (!phone) {
          throw new NotFoundError('Connected sending phone number not found for this workspace');
        }
        if (
          phone.status !== PhoneNumberStatus.CONNECTED ||
          phone.waba.status !== WabaStatus.CONNECTED
        ) {
          throw new AppError(
            422,
            'PHONE_NUMBER_NOT_CONNECTED',
            'Sending phone number or WABA is not connected',
          );
        }

        await this.assertAssignedConversationForSend(
          tx,
          params.tenantId,
          params.userId,
          contact.id,
          phone.id,
          params.canSendToUnassigned ?? true,
        );

        const cswCutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const recentInbound = await tx.message.findFirst({
          where: {
            tenantId: params.tenantId,
            phoneNumberId: phone.id,
            contactId: contact.id,
            direction: MessageDirection.INBOUND,
            createdAt: { gte: cswCutoff },
          },
          select: { id: true },
        });
        if (!recentInbound) {
          throw new AppError(
            422,
            'CUSTOMER_SERVICE_WINDOW_EXPIRED',
            'Cannot send free-form media outside the 24-hour customer service window. Send an approved template message first.',
          );
        }

        const lockedAsset = await lockActiveMediaAssetForAttachment(
          tx,
          params.tenantId,
          params.dto.mediaAssetId,
        );
        if (!lockedAsset) {
          throw new NotFoundError('Ready media asset not found in this workspace');
        }

        let messageType: MessageType;
        if (lockedAsset.mediaType === MediaType.IMAGE) {
          messageType = MessageType.IMAGE;
        } else if (lockedAsset.mediaType === MediaType.DOCUMENT) {
          messageType = MessageType.DOCUMENT;
        } else if (lockedAsset.mediaType === MediaType.VIDEO) {
          messageType = MessageType.VIDEO;
        } else {
          throw new ValidationError('Unsupported media type for outbound messaging');
        }

        const assetDetails = await tx.mediaAsset.findFirst({
          where: {
            id: lockedAsset.id,
            tenantId: params.tenantId,
            deletedAt: null,
          },
          select: {
            mimeType: true,
            originalFilename: true,
            fileSize: true,
          },
        });
        if (!assetDetails) {
          throw new NotFoundError('Ready media asset not found in this workspace');
        }

        const now = new Date();
        const preview = buildMessagePreview(
          messageType,
          normalizedCaption ? { caption: normalizedCaption } : {},
        );
        const conversation = await tx.conversation.upsert({
          where: {
            tenantId_phoneNumberId_contactId: {
              tenantId: params.tenantId,
              phoneNumberId: phone.id,
              contactId: contact.id,
            },
          },
          update: {
            lastMessageAt: now,
            lastMessagePreview: preview,
            status: ConversationStatus.OPEN,
            closedAt: null,
          },
          create: {
            tenantId: params.tenantId,
            phoneNumberId: phone.id,
            contactId: contact.id,
            lastMessageAt: now,
            lastMessagePreview: preview,
          },
          select: { id: true },
        });

        const payloadJson: Record<string, unknown> = {
          mediaAssetId: lockedAsset.id,
          mediaType: lockedAsset.mediaType,
          mimeType: assetDetails.mimeType,
          originalFilename: assetDetails.originalFilename,
          fileSize: assetDetails.fileSize,
        };
        if (normalizedCaption) {
          payloadJson['caption'] = normalizedCaption;
        }

        const replyTarget = await this.resolveReplyTargetTx(
          tx,
          params.tenantId,
          contact.id,
          params.dto.replyToMessageId,
        );

        const created = await tx.message.create({
          data: {
            tenantId: params.tenantId,
            conversationId: conversation.id,
            wabaId: phone.wabaId,
            phoneNumberId: phone.id,
            contactId: contact.id,
            direction: MessageDirection.OUTBOUND,
            type: messageType,
            status: MessageStatus.QUEUED,
            purpose: params.dto.purpose,
            mediaAssetId: lockedAsset.id,
            caption: normalizedCaption,
            ...(replyTarget
              ? {
                  replyToMessageId: replyTarget.replyToMessageId,
                  replyToMetaMessageId: replyTarget.replyToMetaMessageId,
                }
              : {}),
            idempotencyKey: key,
            payloadJson: payloadJson as Prisma.InputJsonValue,
          },
          include: MESSAGE_WITH_CONTACT_INCLUDE,
        });

        await tx.messageEvent.create({
          data: {
            tenantId: params.tenantId,
            messageId: created.id,
            previousStatus: null,
            eventType: MessageStatus.QUEUED,
            source: 'api',
          },
        });

        await tx.outboxEvent.create({
          data: {
            tenantId: params.tenantId,
            eventType: 'message.outbound.queued',
            aggregateId: created.id,
            payloadJson: {
              messageId: created.id,
              purpose: created.purpose,
              type: created.type,
              mediaAssetId: lockedAsset.id,
            } as Prisma.InputJsonValue,
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId: params.tenantId,
            actorUserId: params.userId,
            action: 'message.outbound.queued',
            resourceType: 'message',
            resourceId: created.id,
            ip: params.ip ?? null,
            metadataJson: {
              type: created.type,
              purpose: created.purpose,
              contactId: contact.id,
              phoneNumberId: phone.id,
              mediaAssetId: lockedAsset.id,
            },
          },
        });

        const messageDto = mapMessageDto(created);
        const realtimeOutboxEvents: OutboxEventRecord[] = [
          await tx.outboxEvent.create({
            data: buildOutboxCreateInput(params.tenantId, 'message.created', messageDto.id, {
              conversationId: conversation.id,
              message: messageDto,
            }),
          }),
          await tx.outboxEvent.create({
            data: buildOutboxCreateInput(params.tenantId, 'conversation.updated', conversation.id, {
              conversationId: conversation.id,
              lastMessagePreview: preview,
              lastMessageAt: now.toISOString(),
              status: 'OPEN',
            }),
          }),
        ];

        return { message: messageDto, idempotent: false, realtimeOutboxEvents };
      });
    } catch (error) {
      if (key && isUniqueConstraintError(error)) {
        const existing = await this.db.withTenantAndUserContext(
          params.tenantId,
          params.userId,
          (tx) =>
            tx.message.findFirst({
              where: { tenantId: params.tenantId, idempotencyKey: key },
              include: { contact: { select: { id: true, name: true, phoneE164: true } } },
            }),
        );
        if (existing) {
          return { message: mapMessageDto(existing), idempotent: true };
        }
      }
      throw error;
    }
  }

  async createOutboundTemplateMessage(params: {
    tenantId: string;
    userId: string;
    dto: SendTemplateMessageDto;
    idempotencyKey?: string;
    ip?: string;
    canSendToUnassigned?: boolean;
  }): Promise<{
    message: MessageDto;
    idempotent: boolean;
    realtimeOutboxEvents?: OutboxEventRecord[];
  }> {
    const key = params.idempotencyKey ?? params.dto.idempotencyKey ?? null;

    try {
      return await this.db.withTenantAndUserContext(params.tenantId, params.userId, async (tx) => {
        if (key) {
          const existing = await tx.message.findFirst({
            where: { tenantId: params.tenantId, idempotencyKey: key },
            include: { contact: { select: { id: true, name: true, phoneE164: true } } },
          });
          if (existing) {
            return { message: mapMessageDto(existing), idempotent: true };
          }
        }

        const contact = await tx.contact.findFirst({
          where: { id: params.dto.contactId, tenantId: params.tenantId, deletedAt: null },
          select: {
            id: true,
            name: true,
            phoneE164: true,
            consentStatus: true,
          },
        });
        if (!contact) {
          throw new NotFoundError('Contact not found in this workspace');
        }

        const template = await tx.messageTemplate.findFirst({
          where: { id: params.dto.templateId, tenantId: params.tenantId },
        });
        if (!template) {
          throw new NotFoundError('Message template not found in this workspace');
        }
        if (template.status !== TemplateStatus.APPROVED) {
          throw new AppError(
            422,
            'TEMPLATE_NOT_APPROVED',
            `Template "${template.name}" is ${template.status}; only APPROVED templates can be sent`,
          );
        }

        const effectivePurpose = params.dto.purpose ?? inferPurposeFromCategory(template.category);
        const relevantPurposes =
          effectivePurpose === 'whatsapp_marketing'
            ? [...MARKETING_CONSENT_PURPOSES]
            : [...TRANSACTIONAL_CONSENT_PURPOSES];
        const latestConsent = await tx.consentRecord.findFirst({
          where: {
            tenantId: params.tenantId,
            contactId: contact.id,
            purpose: { in: relevantPurposes },
          },
          orderBy: CONSENT_RECORD_ORDER_BY,
          select: { purpose: true, status: true },
        });

        evaluateOutboundConsent({
          purpose: effectivePurpose,
          contactConsentStatus: contact.consentStatus,
          consentRecords: latestConsent ? [latestConsent] : [],
        });

        const phone = params.dto.phoneNumberId
          ? await tx.phoneNumber.findFirst({
              where: { id: params.dto.phoneNumberId, tenantId: params.tenantId },
              include: { waba: { select: { id: true, status: true } } },
            })
          : await tx.phoneNumber.findFirst({
              where: {
                tenantId: params.tenantId,
                wabaId: template.wabaId,
                status: PhoneNumberStatus.CONNECTED,
              },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              include: { waba: { select: { id: true, status: true } } },
            });

        if (!phone) {
          throw new NotFoundError('Connected sending phone number not found for template WABA');
        }
        if (phone.wabaId !== template.wabaId) {
          throw new ValidationError(
            'Selected sending phone number does not belong to the template WABA',
          );
        }
        if (
          phone.status !== PhoneNumberStatus.CONNECTED ||
          phone.waba.status !== WabaStatus.CONNECTED
        ) {
          throw new AppError(
            422,
            'PHONE_NUMBER_NOT_CONNECTED',
            'Sending phone number or WABA is not connected',
          );
        }

        await this.assertAssignedConversationForSend(
          tx,
          params.tenantId,
          params.userId,
          contact.id,
          phone.id,
          params.canSendToUnassigned ?? true,
        );

        const templateComponents = Array.isArray(template.componentsJson)
          ? template.componentsJson
          : [];
        const hasImageHeader = templateComponents.some((raw) => {
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
          const comp = raw as Record<string, unknown>;
          return (
            typeof comp['type'] === 'string' &&
            comp['type'].toUpperCase() === 'HEADER' &&
            typeof comp['format'] === 'string' &&
            comp['format'].toUpperCase() === 'IMAGE'
          );
        });
        const hasExplicitHeaderComponent = (params.dto.components ?? []).some(
          (c) =>
            typeof c === 'object' &&
            c !== null &&
            String((c as Record<string, unknown>)['type'] ?? '').toLowerCase() === 'header',
        );

        let attachedHeaderMediaAssetId: string | null = null;
        if (hasImageHeader) {
          if (!params.dto.headerMediaAssetId && !hasExplicitHeaderComponent) {
            throw new AppError(
              422,
              'HEADER_IMAGE_REQUIRED',
              'A header image is required for templates with an IMAGE header',
            );
          }
          if (params.dto.headerMediaAssetId) {
            const lockedAsset = await lockActiveMediaAssetForAttachment(
              tx,
              params.tenantId,
              params.dto.headerMediaAssetId,
            );
            if (!lockedAsset) {
              throw new NotFoundError('Ready header image media asset not found in this workspace');
            }
            if (lockedAsset.mediaType !== 'IMAGE') {
              throw new AppError(
                422,
                'INVALID_HEADER_MEDIA_TYPE',
                'Template header media asset must be an IMAGE',
              );
            }
            const assetScan = await tx.mediaAsset.findFirst({
              where: { id: lockedAsset.id, tenantId: params.tenantId, deletedAt: null },
              select: { scanStatus: true },
            });
            if (!assetScan || assetScan.scanStatus === 'INFECTED') {
              throw new AppError(
                422,
                'MEDIA_BLOCKED',
                'Header image media asset is blocked or unavailable',
              );
            }
            attachedHeaderMediaAssetId = lockedAsset.id;
          }
        } else if (params.dto.headerMediaAssetId) {
          throw new AppError(
            422,
            'INVALID_HEADER_MEDIA_TYPE',
            'headerMediaAssetId is only supported for IMAGE-header templates',
          );
        }

        const carouselImageCardIndices: number[] = [];
        for (const raw of templateComponents) {
          if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
          const comp = raw as Record<string, unknown>;
          if (
            typeof comp['type'] === 'string' &&
            comp['type'].toUpperCase() === 'CAROUSEL' &&
            Array.isArray(comp['cards'])
          ) {
            comp['cards'].forEach((rawCard, cardIndex) => {
              if (typeof rawCard !== 'object' || rawCard === null || Array.isArray(rawCard)) {
                return;
              }
              const cardComps = Array.isArray((rawCard as Record<string, unknown>)['components'])
                ? ((rawCard as Record<string, unknown>)['components'] as unknown[])
                : [];
              const hasCardImageHeader = cardComps.some((rc) => {
                if (typeof rc !== 'object' || rc === null || Array.isArray(rc)) return false;
                const cc = rc as Record<string, unknown>;
                return (
                  typeof cc['type'] === 'string' &&
                  cc['type'].toUpperCase() === 'HEADER' &&
                  typeof cc['format'] === 'string' &&
                  cc['format'].toUpperCase() === 'IMAGE'
                );
              });
              if (hasCardImageHeader) {
                carouselImageCardIndices.push(cardIndex);
              }
            });
          }
        }

        const validatedCarouselMediaAssetIds: Array<{ cardIndex: number; mediaAssetId: string }> =
          [];
        if (carouselImageCardIndices.length > 0) {
          const providedIds = params.dto.carouselCardMediaAssetIds ?? [];
          if (providedIds.length !== carouselImageCardIndices.length) {
            throw new AppError(
              422,
              'CAROUSEL_CARD_MEDIA_REQUIRED',
              `Carousel template requires ${carouselImageCardIndices.length} card header image(s)`,
            );
          }
          for (let i = 0; i < carouselImageCardIndices.length; i++) {
            const cardIndex = carouselImageCardIndices[i]!;
            const assetId = providedIds[i]!;
            const lockedAsset = await lockActiveMediaAssetForAttachment(
              tx,
              params.tenantId,
              assetId,
            );
            if (!lockedAsset) {
              throw new NotFoundError(
                `Ready carousel card ${cardIndex + 1} image media asset not found in this workspace`,
              );
            }
            if (lockedAsset.mediaType !== 'IMAGE') {
              throw new AppError(
                422,
                'INVALID_HEADER_MEDIA_TYPE',
                'Carousel card header media asset must be an IMAGE',
              );
            }
            const assetScan = await tx.mediaAsset.findFirst({
              where: { id: lockedAsset.id, tenantId: params.tenantId, deletedAt: null },
              select: { scanStatus: true },
            });
            if (!assetScan || assetScan.scanStatus === 'INFECTED') {
              throw new AppError(
                422,
                'MEDIA_BLOCKED',
                'Carousel card header image media asset is blocked or unavailable',
              );
            }
            validatedCarouselMediaAssetIds.push({ cardIndex, mediaAssetId: lockedAsset.id });
          }
        } else if (
          params.dto.carouselCardMediaAssetIds &&
          params.dto.carouselCardMediaAssetIds.length > 0
        ) {
          throw new AppError(
            422,
            'INVALID_CAROUSEL_MEDIA',
            'carouselCardMediaAssetIds is only supported for CAROUSEL templates with IMAGE card headers',
          );
        }

        const now = new Date();
        const preview = buildMessagePreview(MessageType.TEMPLATE, {}, template.name);
        const conversation = await tx.conversation.upsert({
          where: {
            tenantId_phoneNumberId_contactId: {
              tenantId: params.tenantId,
              phoneNumberId: phone.id,
              contactId: contact.id,
            },
          },
          update: {
            lastMessageAt: now,
            lastMessagePreview: preview,
            status: ConversationStatus.OPEN,
            closedAt: null,
          },
          create: {
            tenantId: params.tenantId,
            phoneNumberId: phone.id,
            contactId: contact.id,
            lastMessageAt: now,
            lastMessagePreview: preview,
          },
          select: { id: true },
        });

        const replyTarget = await this.resolveReplyTargetTx(
          tx,
          params.tenantId,
          contact.id,
          params.dto.replyToMessageId,
        );

        const created = await tx.message.create({
          data: {
            tenantId: params.tenantId,
            conversationId: conversation.id,
            wabaId: phone.wabaId,
            phoneNumberId: phone.id,
            contactId: contact.id,
            direction: MessageDirection.OUTBOUND,
            type: MessageType.TEMPLATE,
            status: MessageStatus.QUEUED,
            purpose: effectivePurpose,
            templateId: template.id,
            templateName: template.name,
            templateLanguage: template.language,
            ...(attachedHeaderMediaAssetId ? { mediaAssetId: attachedHeaderMediaAssetId } : {}),
            ...(replyTarget
              ? {
                  replyToMessageId: replyTarget.replyToMessageId,
                  replyToMetaMessageId: replyTarget.replyToMetaMessageId,
                }
              : {}),
            idempotencyKey: key,
            payloadJson: {
              templateName: template.name,
              languageCode: template.language,
              components: params.dto.components ?? [],
              ...(validatedCarouselMediaAssetIds.length > 0
                ? { carouselCardMediaAssetIds: validatedCarouselMediaAssetIds }
                : {}),
            } as Prisma.InputJsonValue,
          },
          include: MESSAGE_WITH_CONTACT_INCLUDE,
        });

        await tx.messageEvent.create({
          data: {
            tenantId: params.tenantId,
            messageId: created.id,
            previousStatus: null,
            eventType: MessageStatus.QUEUED,
            source: 'api',
          },
        });

        await tx.outboxEvent.create({
          data: {
            tenantId: params.tenantId,
            eventType: 'message.outbound.queued',
            aggregateId: created.id,
            payloadJson: {
              messageId: created.id,
              purpose: created.purpose,
              type: created.type,
            } as Prisma.InputJsonValue,
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId: params.tenantId,
            actorUserId: params.userId,
            action: 'message.outbound.queued',
            resourceType: 'message',
            resourceId: created.id,
            ip: params.ip ?? null,
            metadataJson: {
              type: created.type,
              purpose: created.purpose,
              contactId: contact.id,
              templateId: template.id,
            },
          },
        });

        const messageDto = mapMessageDto(created);
        const realtimeOutboxEvents: OutboxEventRecord[] = [
          await tx.outboxEvent.create({
            data: buildOutboxCreateInput(params.tenantId, 'message.created', messageDto.id, {
              conversationId: conversation.id,
              message: messageDto,
            }),
          }),
          await tx.outboxEvent.create({
            data: buildOutboxCreateInput(params.tenantId, 'conversation.updated', conversation.id, {
              conversationId: conversation.id,
              lastMessagePreview: preview,
              lastMessageAt: now.toISOString(),
              status: 'OPEN',
            }),
          }),
        ];

        return { message: messageDto, idempotent: false, realtimeOutboxEvents };
      });
    } catch (error) {
      if (key && isUniqueConstraintError(error)) {
        const existing = await this.db.withTenantAndUserContext(
          params.tenantId,
          params.userId,
          (tx) =>
            tx.message.findFirst({
              where: { tenantId: params.tenantId, idempotencyKey: key },
              include: { contact: { select: { id: true, name: true, phoneE164: true } } },
            }),
        );
        if (existing) {
          return { message: mapMessageDto(existing), idempotent: true };
        }
      }
      throw error;
    }
  }

  async markDispatched(tenantId: string, messageId: string): Promise<void> {
    const now = new Date();
    await this.db.withTenantContext(tenantId, async (tx) => {
      await tx.message.updateMany({
        where: { id: messageId, tenantId, dispatchedAt: null },
        data: { dispatchedAt: now },
      });
      await tx.outboxEvent.updateMany({
        where: { tenantId, aggregateId: messageId, publishedAt: null },
        data: { publishedAt: now },
      });
    });
  }

  async listMessages(
    tenantId: string,
    userId: string,
    query: ListMessagesQueryDto,
    canReadAll = true,
  ): Promise<CursorPaginatedResultDto<MessageDto>> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const where: Prisma.MessageWhereInput = { tenantId };
      if (!canReadAll) {
        where.conversation = { assignedUserId: userId };
      }
      if (query.direction) where.direction = query.direction;
      if (query.status) where.status = query.status;
      if (query.type) where.type = query.type;
      if (query.contactId) where.contactId = query.contactId;
      if (query.from || query.to) {
        where.createdAt = {
          ...(query.from ? { gte: new Date(query.from) } : {}),
          ...(query.to ? { lte: new Date(query.to) } : {}),
        };
      }

      const rows = await tx.message.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: query.limit + 1,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
        include: { contact: { select: { id: true, name: true, phoneE164: true } } },
      });

      const hasMore = rows.length > query.limit;
      const items = (hasMore ? rows.slice(0, query.limit) : rows).map(mapMessageDto);
      const nextCursor = hasMore ? (items[items.length - 1]?.id ?? null) : null;

      return { items, nextCursor, hasMore };
    });
  }

  async getMessageDetails(
    tenantId: string,
    userId: string,
    messageId: string,
    canReadAll = true,
  ): Promise<{ message: MessageDto; events: MessageEventDto[] }> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const msg = await tx.message.findFirst({
        where: { id: messageId, tenantId },
        include: {
          contact: { select: { id: true, name: true, phoneE164: true } },
          conversation: { select: { assignedUserId: true } },
          events: { orderBy: [{ occurredAt: 'asc' }, { createdAt: 'asc' }] },
        },
      });
      if (!msg) {
        throw new NotFoundError('Message not found');
      }
      if (!canReadAll && msg.conversation?.assignedUserId !== userId) {
        throw new ForbiddenError('You do not have access to this message');
      }
      return {
        message: mapMessageDto(msg),
        events: msg.events.map(mapMessageEventDto),
      };
    });
  }

  async listContactMessages(
    tenantId: string,
    userId: string,
    contactId: string,
    query: ListMessagesQueryDto,
    canReadAll = true,
  ): Promise<CursorPaginatedResultDto<MessageDto>> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const contact = await tx.contact.findFirst({
        where: { id: contactId, tenantId },
        select: { id: true },
      });
      if (!contact) {
        throw new NotFoundError('Contact not found');
      }
      return this.listMessages(tenantId, userId, { ...query, contactId }, canReadAll);
    });
  }

  async recoverTenantOutboundDispatches(
    tenantId: string,
    dispatcher: OutboundMessageDispatcher,
    logger?: AppLogger,
    limit = 50,
    staleProcessingMs = 5 * 60 * 1000,
  ): Promise<{ recovered: number; staleReclaimed: number; failed: number }> {
    const staleCutoff = new Date(Date.now() - staleProcessingMs);

    const { staleReclaimed, candidates } = await this.db.withTenantContext(tenantId, async (tx) => {
      const staleRows = await tx.message.findMany({
        where: {
          tenantId,
          direction: MessageDirection.OUTBOUND,
          status: MessageStatus.PROCESSING,
          OR: [
            { processingStartedAt: { lt: staleCutoff } },
            { processingStartedAt: null, createdAt: { lt: staleCutoff } },
          ],
        },
        take: limit,
        select: { id: true, attemptCount: true, metaMessageId: true },
      });

      let reclaimed = 0;
      for (const stale of staleRows) {
        if (stale.metaMessageId) {
          // Provider already returned wamid before crash -> never resend; reconcile to SENT
          const res = await tx.message.updateMany({
            where: { id: stale.id, tenantId, status: MessageStatus.PROCESSING },
            data: {
              status: MessageStatus.SENT,
              processingStartedAt: null,
              sentAt: new Date(),
            },
          });
          if (res.count === 1) {
            await tx.messageEvent.create({
              data: {
                tenantId,
                messageId: stale.id,
                previousStatus: MessageStatus.PROCESSING,
                eventType: MessageStatus.SENT,
                source: 'recovery',
              },
            });
            await this.syncCampaignRecipientFromRecovery(
              tx,
              tenantId,
              stale.id,
              CampaignRecipientStatus.SENT,
              { sentAt: new Date() },
            );
            reclaimed += 1;
          }
        } else {
          // Worker crashed/timed out while PROCESSING without persisted wamid:
          // Meta may have accepted the request, so mark UNKNOWN and never auto-resend.
          const res = await tx.message.updateMany({
            where: { id: stale.id, tenantId, status: MessageStatus.PROCESSING },
            data: {
              status: MessageStatus.UNKNOWN,
              processingStartedAt: null,
              failedAt: null,
              failureCode: 'WORKER_CRASH_AMBIGUOUS',
              failureMessage:
                'Worker crashed or timed out while processing; delivery state is ambiguous and not auto-retried',
            },
          });
          if (res.count === 1) {
            await tx.messageEvent.create({
              data: {
                tenantId,
                messageId: stale.id,
                previousStatus: MessageStatus.PROCESSING,
                eventType: MessageStatus.UNKNOWN,
                source: 'recovery',
              },
            });
            await this.syncCampaignRecipientFromRecovery(
              tx,
              tenantId,
              stale.id,
              CampaignRecipientStatus.UNKNOWN,
              {
                errorCode: 'WORKER_CRASH_AMBIGUOUS',
                failureMessage:
                  'Worker crashed or timed out while processing; delivery state is ambiguous and not auto-retried',
              },
            );
            reclaimed += 1;
          }
        }
      }

      const pending = await tx.message.findMany({
        where: {
          tenantId,
          direction: MessageDirection.OUTBOUND,
          status: MessageStatus.QUEUED,
          metaMessageId: null,
          OR: [{ dispatchedAt: null }, { attemptCount: { gt: 0 }, updatedAt: { lt: staleCutoff } }],
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit,
        select: { id: true, purpose: true, attemptCount: true },
      });

      return { staleReclaimed: reclaimed, candidates: pending };
    });

    let recovered = 0;
    let failed = 0;
    for (const item of candidates) {
      try {
        const suffix = item.attemptCount > 0 ? `-retry-${item.attemptCount}` : '';
        await dispatcher.enqueue(
          { messageId: item.id, tenantId, purpose: item.purpose },
          { jobId: `out-msg-${item.id}${suffix}` },
        );
        await this.markDispatched(tenantId, item.id);
        recovered += 1;
      } catch (err) {
        failed += 1;
        logger?.warn(
          {
            tenantId,
            messageId: item.id,
            errName: err instanceof Error ? err.name : 'UnknownError',
          },
          'Outbound message recovery enqueue failed',
        );
      }
    }

    return { recovered, staleReclaimed, failed };
  }

  private async syncCampaignRecipientFromRecovery(
    tx: Prisma.TransactionClient,
    tenantId: string,
    messageId: string,
    targetStatus: CampaignRecipientStatus,
    details: { sentAt?: Date; errorCode?: string; failureMessage?: string },
  ): Promise<void> {
    const rec = await tx.campaignRecipient.findFirst({
      where: { tenantId, messageId },
      select: { id: true, campaignId: true, status: true },
    });
    if (!rec || !canAdvanceCampaignRecipientStatus(rec.status, targetStatus)) {
      return;
    }
    const upd = await tx.campaignRecipient.updateMany({
      where: { id: rec.id, tenantId, status: rec.status },
      data: {
        status: targetStatus,
        ...(details.sentAt ? { sentAt: details.sentAt } : {}),
        ...(details.errorCode !== undefined ? { errorCode: details.errorCode } : {}),
        ...(details.failureMessage !== undefined ? { failureMessage: details.failureMessage } : {}),
      },
    });
    if (upd.count === 1) {
      const remaining = await tx.campaignRecipient.count({
        where: {
          tenantId,
          campaignId: rec.campaignId,
          status: {
            in: [
              CampaignRecipientStatus.PENDING,
              CampaignRecipientStatus.QUEUED,
              CampaignRecipientStatus.PROCESSING,
            ],
          },
        },
      });
      if (remaining === 0) {
        await tx.campaign.updateMany({
          where: {
            id: rec.campaignId,
            tenantId,
            status: CampaignStatus.RUNNING,
            dispatchPreparedAt: { not: null },
          },
          data: {
            status: CampaignStatus.COMPLETED,
            completedAt: new Date(),
            dispatchOwnerId: null,
            dispatchLeaseExpiresAt: null,
          },
        });
      }
    }
  }
}
