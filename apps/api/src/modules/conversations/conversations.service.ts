import type { ConversationStatusDto } from '@whatsapp-saas/shared-types';
import type { AppLogger } from '../../common/logger/logger.js';
import type { OutboxEventRecord, RealtimeEventPublisher } from '../../realtime/realtime.events.js';
import type { ConversationsRepository } from './conversations.repository.js';
import type {
  ListConversationMessagesQueryDto,
  ListConversationsQueryDto,
} from './conversations.schema.js';

export class ConversationsService {
  constructor(
    private readonly repository: ConversationsRepository,
    private readonly logger?: AppLogger,
    private readonly realtimePublisher?: RealtimeEventPublisher,
  ) {}

  private async publishSafely(tenantId: string, events: OutboxEventRecord[]): Promise<void> {
    if (!this.realtimePublisher || events.length === 0) {
      return;
    }
    try {
      await this.realtimePublisher.publishOutboxEvents(tenantId, events);
    } catch (err) {
      this.logger?.warn(
        {
          tenantId,
          eventCount: events.length,
          errName: err instanceof Error ? err.name : 'UnknownError',
        },
        'Failed to publish conversation outbox events to realtime gateway',
      );
    }
  }

  async listConversations(
    tenantId: string,
    currentUserId: string,
    query: ListConversationsQueryDto,
    canReadAll = true,
  ) {
    return this.repository.listConversations(tenantId, currentUserId, query, canReadAll);
  }

  async listAssignableMembers(tenantId: string) {
    return this.repository.listAssignableMembers(tenantId);
  }

  async getConversationById(
    tenantId: string,
    conversationId: string,
    access?: { currentUserId: string; canReadAll: boolean },
  ) {
    return this.repository.getConversationById(tenantId, conversationId, access);
  }

  async listConversationMessages(
    tenantId: string,
    conversationId: string,
    query: ListConversationMessagesQueryDto,
    access?: { currentUserId: string; canReadAll: boolean },
  ) {
    return this.repository.listConversationMessages(tenantId, conversationId, query, access);
  }

  async assignConversation(
    tenantId: string,
    actorUserId: string,
    conversationId: string,
    assignedUserId: string | null,
    ip?: string,
  ) {
    const result = await this.repository.assignConversation(
      tenantId,
      actorUserId,
      conversationId,
      assignedUserId,
      ip,
    );
    await this.publishSafely(tenantId, result.outboxEvents);
    return result.conversation;
  }

  async updateConversationStatus(
    tenantId: string,
    actorUserId: string,
    conversationId: string,
    status: ConversationStatusDto,
    ip?: string,
    canReadAll = true,
  ) {
    const result = await this.repository.updateConversationStatus(
      tenantId,
      actorUserId,
      conversationId,
      status,
      ip,
      canReadAll,
    );
    await this.publishSafely(tenantId, result.outboxEvents);
    return result.conversation;
  }

  async markConversationRead(
    tenantId: string,
    conversationId: string,
    access?: { currentUserId: string; canReadAll: boolean },
  ) {
    const result = await this.repository.markConversationRead(tenantId, conversationId, access);
    await this.publishSafely(tenantId, result.outboxEvents);
    return result.conversation;
  }
}
