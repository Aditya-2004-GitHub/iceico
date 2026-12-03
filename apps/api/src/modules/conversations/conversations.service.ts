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
  ) {
    return this.repository.listConversations(tenantId, currentUserId, query);
  }

  async listAssignableMembers(tenantId: string) {
    return this.repository.listAssignableMembers(tenantId);
  }

  async getConversationById(tenantId: string, conversationId: string) {
    return this.repository.getConversationById(tenantId, conversationId);
  }

  async listConversationMessages(
    tenantId: string,
    conversationId: string,
    query: ListConversationMessagesQueryDto,
  ) {
    return this.repository.listConversationMessages(tenantId, conversationId, query);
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
  ) {
    const result = await this.repository.updateConversationStatus(
      tenantId,
      actorUserId,
      conversationId,
      status,
      ip,
    );
    await this.publishSafely(tenantId, result.outboxEvents);
    return result.conversation;
  }

  async markConversationRead(tenantId: string, conversationId: string) {
    const result = await this.repository.markConversationRead(tenantId, conversationId);
    await this.publishSafely(tenantId, result.outboxEvents);
    return result.conversation;
  }
}
