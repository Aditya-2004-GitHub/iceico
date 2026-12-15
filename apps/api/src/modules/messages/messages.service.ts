import type { MessageDto } from '@whatsapp-saas/shared-types';
import type { AppLogger } from '../../common/logger/logger.js';
import type { OutboxEventRecord, RealtimeEventPublisher } from '../../realtime/realtime.events.js';
import type { OutboundMessageDispatcher } from './messages.dispatcher.js';
import type { MessagesRepository } from './messages.repository.js';
import type {
  SendMediaMessageDto,
  SendTemplateMessageDto,
  SendTextMessageDto,
} from './messages.schema.js';

export class MessagesService {
  constructor(
    private readonly repository: MessagesRepository,
    private readonly dispatcher?: OutboundMessageDispatcher,
    private readonly logger?: AppLogger,
    private readonly realtimePublisher?: RealtimeEventPublisher,
  ) {}

  private async publishOutboxSafely(tenantId: string, events?: OutboxEventRecord[]): Promise<void> {
    if (!this.realtimePublisher || !events || events.length === 0) {
      return;
    }
    try {
      await this.realtimePublisher.publishOutboxEvents(tenantId, events);
    } catch (err) {
      this.logger?.warn(
        {
          tenantId,
          errName: err instanceof Error ? err.name : 'UnknownError',
        },
        'Failed to publish outbound message realtime events',
      );
    }
  }

  async sendTextMessage(params: {
    tenantId: string;
    userId: string;
    dto: SendTextMessageDto;
    idempotencyKey?: string;
    ip?: string;
    canSendToUnassigned?: boolean;
  }): Promise<{ message: MessageDto; idempotent: boolean; dispatched: boolean }> {
    const result = await this.repository.createOutboundTextMessage(params);
    await this.publishOutboxSafely(params.tenantId, result.realtimeOutboxEvents);
    if (result.idempotent || !this.dispatcher) {
      return {
        message: result.message,
        idempotent: result.idempotent,
        dispatched: Boolean(result.message.id && result.idempotent),
      };
    }

    const dispatched = await this.dispatchMessage(
      params.tenantId,
      result.message.id,
      result.message.purpose,
    );
    return { message: result.message, idempotent: result.idempotent, dispatched };
  }

  async sendTemplateMessage(params: {
    tenantId: string;
    userId: string;
    dto: SendTemplateMessageDto;
    idempotencyKey?: string;
    ip?: string;
    canSendToUnassigned?: boolean;
  }): Promise<{ message: MessageDto; idempotent: boolean; dispatched: boolean }> {
    const result = await this.repository.createOutboundTemplateMessage(params);
    await this.publishOutboxSafely(params.tenantId, result.realtimeOutboxEvents);
    if (result.idempotent || !this.dispatcher) {
      return {
        message: result.message,
        idempotent: result.idempotent,
        dispatched: Boolean(result.message.id && result.idempotent),
      };
    }

    const dispatched = await this.dispatchMessage(
      params.tenantId,
      result.message.id,
      result.message.purpose,
    );
    return { message: result.message, idempotent: result.idempotent, dispatched };
  }

  async sendMediaMessage(params: {
    tenantId: string;
    userId: string;
    dto: SendMediaMessageDto;
    idempotencyKey?: string;
    ip?: string;
    canSendToUnassigned?: boolean;
  }): Promise<{ message: MessageDto; idempotent: boolean; dispatched: boolean }> {
    const result = await this.repository.createOutboundMediaMessage(params);
    await this.publishOutboxSafely(params.tenantId, result.realtimeOutboxEvents);
    if (result.idempotent || !this.dispatcher) {
      return {
        message: result.message,
        idempotent: result.idempotent,
        dispatched: Boolean(result.message.id && result.idempotent),
      };
    }

    const dispatched = await this.dispatchMessage(
      params.tenantId,
      result.message.id,
      result.message.purpose,
    );
    return { message: result.message, idempotent: result.idempotent, dispatched };
  }

  private async dispatchMessage(
    tenantId: string,
    messageId: string,
    purpose: string,
  ): Promise<boolean> {
    if (!this.dispatcher) return false;
    try {
      await this.dispatcher.enqueue(
        { messageId, tenantId, purpose },
        { jobId: `out-msg-${messageId}` },
      );
      await this.repository.markDispatched(tenantId, messageId);
      return true;
    } catch (err) {
      this.logger?.warn(
        {
          tenantId,
          messageId,
          errName: err instanceof Error ? err.name : 'UnknownError',
        },
        'Outbound message persisted; BullMQ dispatch failed and awaits outbox recovery',
      );
      return false;
    }
  }
}
