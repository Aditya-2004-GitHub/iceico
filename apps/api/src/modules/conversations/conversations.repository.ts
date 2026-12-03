import {
  ConversationStatus,
  type DatabaseService,
  MembershipStatus,
  type Prisma,
  UserStatus,
} from '@whatsapp-saas/database';
import type {
  ConversationDto,
  ConversationStatusDto,
  CursorPaginatedResultDto,
  InboxMemberDto,
  MessageDto,
} from '@whatsapp-saas/shared-types';
import { NotFoundError, ValidationError } from '../../common/errors/app-error.js';
import { buildOutboxCreateInput, type OutboxEventRecord } from '../../realtime/realtime.events.js';
import type {
  ListConversationMessagesQueryDto,
  ListConversationsQueryDto,
} from './conversations.schema.js';

type ConversationRow = Prisma.ConversationGetPayload<{
  include: {
    contact: {
      select: { id: true; name: true; phoneE164: true; email: true; consentStatus: true };
    };
    phoneNumber: { select: { id: true; displayPhoneNumber: true } };
    assignee: {
      include: { user: { select: { id: true; name: true; email: true } } };
    };
  };
}>;

function toConversationDto(row: ConversationRow): ConversationDto {
  return {
    id: row.id,
    tenantId: row.tenantId,
    phoneNumberId: row.phoneNumberId,
    displayPhoneNumber: row.phoneNumber.displayPhoneNumber,
    contactId: row.contactId,
    contactName: row.contact.name,
    contactPhoneE164: row.contact.phoneE164,
    contactEmail: row.contact.email,
    contactConsentStatus: row.contact.consentStatus,
    status: row.status as ConversationStatusDto,
    assignedUserId: row.assignedUserId,
    assignedUserName: row.assignee?.user.name ?? null,
    assignedUserEmail: row.assignee?.user.email ?? null,
    unreadCount: row.unreadCount,
    lastMessagePreview: row.lastMessagePreview,
    lastMessageAt: row.lastMessageAt ? row.lastMessageAt.toISOString() : null,
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toMessageDto(
  row: Prisma.MessageGetPayload<{
    include: {
      contact: { select: { id: true; name: true; phoneE164: true } };
    };
  }>,
): MessageDto {
  const payload =
    typeof row.payloadJson === 'object' &&
    row.payloadJson !== null &&
    !Array.isArray(row.payloadJson)
      ? (row.payloadJson as Record<string, unknown>)
      : {};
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
    metaMessageId: row.metaMessageId,
    idempotencyKey: row.idempotencyKey,
    failureCode: row.failureCode,
    failureMessage: row.failureMessage,
    attemptCount: row.attemptCount,
    payload,
    sentAt: row.sentAt ? row.sentAt.toISOString() : null,
    deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
    readAt: row.readAt ? row.readAt.toISOString() : null,
    failedAt: row.failedAt ? row.failedAt.toISOString() : null,
    cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const CONVERSATION_INCLUDE = {
  contact: {
    select: { id: true, name: true, phoneE164: true, email: true, consentStatus: true },
  },
  phoneNumber: { select: { id: true, displayPhoneNumber: true } },
  assignee: {
    include: { user: { select: { id: true, name: true, email: true } } },
  },
} as const;

export class ConversationsRepository {
  constructor(private readonly db: DatabaseService) {}

  async listConversations(
    tenantId: string,
    currentUserId: string,
    query: ListConversationsQueryDto,
  ): Promise<CursorPaginatedResultDto<ConversationDto> & { unreadConversations: number }> {
    return this.db.withTenantContext(tenantId, async (tx) => {
      const where: Prisma.ConversationWhereInput = { tenantId };

      if (query.status !== 'ALL') {
        where.status = query.status as ConversationStatus;
      }

      if (query.unreadOnly) {
        where.unreadCount = { gt: 0 };
      }

      if (query.assignment === 'mine') {
        where.assignedUserId = currentUserId;
      } else if (query.assignment === 'unassigned') {
        where.assignedUserId = null;
      } else if (query.assignment === 'assigned') {
        where.assignedUserId = { not: null };
      }

      if (query.assignedUserId) {
        where.assignedUserId = query.assignedUserId;
      }

      if (query.search) {
        where.contact = {
          deletedAt: null,
          OR: [
            { name: { contains: query.search, mode: 'insensitive' } },
            { phoneE164: { contains: query.search, mode: 'insensitive' } },
          ],
        };
      }

      const [rows, unreadConversations] = await Promise.all([
        tx.conversation.findMany({
          where,
          include: CONVERSATION_INCLUDE,
          orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
          take: query.limit + 1,
          ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
        }),
        tx.conversation.count({
          where: { tenantId, unreadCount: { gt: 0 } },
        }),
      ]);

      const hasMore = rows.length > query.limit;
      const sliced = hasMore ? rows.slice(0, query.limit) : rows;
      return {
        items: sliced.map(toConversationDto),
        nextCursor: hasMore && sliced.length > 0 ? sliced[sliced.length - 1]!.id : null,
        hasMore,
        unreadConversations,
      };
    });
  }

  async listAssignableMembers(tenantId: string): Promise<InboxMemberDto[]> {
    return this.db.withTenantContext(tenantId, async (tx) => {
      const memberships = await tx.tenantMembership.findMany({
        where: {
          tenantId,
          status: MembershipStatus.ACTIVE,
          user: { deletedAt: null, status: UserStatus.ACTIVE },
        },
        include: {
          user: { select: { id: true, name: true, email: true } },
          role: { select: { name: true } },
        },
        orderBy: { createdAt: 'asc' },
      });
      return memberships.map((m) => ({
        userId: m.user.id,
        name: m.user.name,
        email: m.user.email,
        roleName: m.role.name,
      }));
    });
  }

  async getConversationById(tenantId: string, conversationId: string): Promise<ConversationDto> {
    return this.db.withTenantContext(tenantId, async (tx) => {
      const row = await tx.conversation.findFirst({
        where: { id: conversationId, tenantId },
        include: CONVERSATION_INCLUDE,
      });
      if (!row) {
        throw new NotFoundError('Conversation not found');
      }
      return toConversationDto(row);
    });
  }

  async listConversationMessages(
    tenantId: string,
    conversationId: string,
    query: ListConversationMessagesQueryDto,
  ): Promise<CursorPaginatedResultDto<MessageDto>> {
    return this.db.withTenantContext(tenantId, async (tx) => {
      const exists = await tx.conversation.findFirst({
        where: { id: conversationId, tenantId },
        select: { id: true },
      });
      if (!exists) {
        throw new NotFoundError('Conversation not found');
      }

      const rows = await tx.message.findMany({
        where: { tenantId, conversationId },
        include: {
          contact: { select: { id: true, name: true, phoneE164: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: query.limit + 1,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      });

      const hasMore = rows.length > query.limit;
      const sliced = hasMore ? rows.slice(0, query.limit) : rows;
      const chronological = [...sliced].reverse().map(toMessageDto);
      return {
        items: chronological,
        nextCursor: hasMore && sliced.length > 0 ? sliced[sliced.length - 1]!.id : null,
        hasMore,
      };
    });
  }

  async assignConversation(
    tenantId: string,
    actorUserId: string,
    conversationId: string,
    assignedUserId: string | null,
    ip?: string,
  ): Promise<{ conversation: ConversationDto; outboxEvents: OutboxEventRecord[] }> {
    return this.db.withTenantAndUserContext(tenantId, actorUserId, async (tx) => {
      const existing = await tx.conversation.findFirst({
        where: { id: conversationId, tenantId },
        select: { id: true, assignedUserId: true },
      });
      if (!existing) {
        throw new NotFoundError('Conversation not found');
      }

      if (assignedUserId !== null) {
        const member = await tx.tenantMembership.findFirst({
          where: {
            tenantId,
            userId: assignedUserId,
            status: MembershipStatus.ACTIVE,
            user: { deletedAt: null, status: UserStatus.ACTIVE },
          },
          select: { id: true },
        });
        if (!member) {
          throw new ValidationError('Assignee must be an active member of this workspace');
        }
      }

      const updated = await tx.conversation.update({
        where: { id: existing.id },
        data: { assignedUserId },
        include: CONVERSATION_INCLUDE,
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          action: assignedUserId ? 'conversation.assigned' : 'conversation.unassigned',
          resourceType: 'conversation',
          resourceId: existing.id,
          ip: ip ?? null,
          metadataJson: {
            previousAssignedUserId: existing.assignedUserId,
            assignedUserId,
          },
        },
      });

      const dto = toConversationDto(updated);
      const outboxEvents: OutboxEventRecord[] = [];
      outboxEvents.push(
        await tx.outboxEvent.create({
          data: buildOutboxCreateInput(tenantId, 'conversation.assigned', dto.id, {
            conversationId: dto.id,
            assignedUserId: dto.assignedUserId,
            assignedUserName: dto.assignedUserName,
            assignedUserEmail: dto.assignedUserEmail,
          }),
        }),
      );
      outboxEvents.push(
        await tx.outboxEvent.create({
          data: buildOutboxCreateInput(tenantId, 'conversation.updated', dto.id, {
            conversation: dto,
          }),
        }),
      );

      return { conversation: dto, outboxEvents };
    });
  }

  async updateConversationStatus(
    tenantId: string,
    actorUserId: string,
    conversationId: string,
    nextStatus: ConversationStatusDto,
    ip?: string,
  ): Promise<{ conversation: ConversationDto; outboxEvents: OutboxEventRecord[] }> {
    return this.db.withTenantAndUserContext(tenantId, actorUserId, async (tx) => {
      const existing = await tx.conversation.findFirst({
        where: { id: conversationId, tenantId },
        select: { id: true, status: true },
      });
      if (!existing) {
        throw new NotFoundError('Conversation not found');
      }

      const isClosed = nextStatus === 'CLOSED' || nextStatus === 'RESOLVED';
      const updated = await tx.conversation.update({
        where: { id: existing.id },
        data: {
          status: nextStatus as ConversationStatus,
          closedAt: isClosed ? new Date() : null,
        },
        include: CONVERSATION_INCLUDE,
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          action: isClosed ? 'conversation.closed' : 'conversation.reopened',
          resourceType: 'conversation',
          resourceId: existing.id,
          ip: ip ?? null,
          metadataJson: {
            previousStatus: existing.status,
            status: nextStatus,
          },
        },
      });

      const dto = toConversationDto(updated);
      const outboxEvents: OutboxEventRecord[] = [];
      const eventName = isClosed ? 'conversation.closed' : 'conversation.reopened';
      outboxEvents.push(
        await tx.outboxEvent.create({
          data: buildOutboxCreateInput(tenantId, eventName, dto.id, {
            conversationId: dto.id,
            status: dto.status,
            closedAt: dto.closedAt,
          }),
        }),
      );
      outboxEvents.push(
        await tx.outboxEvent.create({
          data: buildOutboxCreateInput(tenantId, 'conversation.updated', dto.id, {
            conversation: dto,
          }),
        }),
      );

      return { conversation: dto, outboxEvents };
    });
  }

  async markConversationRead(
    tenantId: string,
    conversationId: string,
  ): Promise<{ conversation: ConversationDto; outboxEvents: OutboxEventRecord[] }> {
    return this.db.withTenantContext(tenantId, async (tx) => {
      const existing = await tx.conversation.findFirst({
        where: { id: conversationId, tenantId },
        include: CONVERSATION_INCLUDE,
      });
      if (!existing) {
        throw new NotFoundError('Conversation not found');
      }

      if (existing.unreadCount === 0) {
        return { conversation: toConversationDto(existing), outboxEvents: [] };
      }

      const updated = await tx.conversation.update({
        where: { id: existing.id },
        data: { unreadCount: 0 },
        include: CONVERSATION_INCLUDE,
      });
      const dto = toConversationDto(updated);
      const outboxEvent = await tx.outboxEvent.create({
        data: buildOutboxCreateInput(tenantId, 'conversation.unread.updated', dto.id, {
          conversationId: dto.id,
          unreadCount: 0,
        }),
      });
      return { conversation: dto, outboxEvents: [outboxEvent] };
    });
  }
}
