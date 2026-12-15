import { randomUUID } from 'node:crypto';
import type { Prisma } from '@whatsapp-saas/database';
import type { RealtimeEventEnvelope, RealtimeEventName } from '@whatsapp-saas/shared-types';

export interface OutboxEventRecord {
  id: string;
  tenantId: string;
  eventType: string;
  aggregateId: string;
  payloadJson: Prisma.JsonValue;
  createdAt: Date;
}

export interface RealtimeEventPublisher {
  publishOutboxEvents(tenantId: string, events: OutboxEventRecord[]): Promise<void>;
}

export function tenantRoom(tenantId: string): string {
  return `tenant:${tenantId}`;
}

export function userTenantRoom(tenantId: string, userId: string): string {
  return `tenant:${tenantId}:user:${userId}`;
}

export function conversationRoom(tenantId: string, conversationId: string): string {
  return `tenant:${tenantId}:conversation:${conversationId}`;
}

export function buildOutboxCreateInput(
  tenantId: string,
  eventType: RealtimeEventName,
  aggregateId: string,
  payload: Record<string, unknown>,
): Prisma.OutboxEventUncheckedCreateInput {
  return {
    id: randomUUID(),
    tenantId,
    eventType,
    aggregateId,
    payloadJson: payload as Prisma.InputJsonValue,
  };
}

export function toRealtimeEnvelope(record: OutboxEventRecord): RealtimeEventEnvelope {
  const payload =
    typeof record.payloadJson === 'object' &&
    record.payloadJson !== null &&
    !Array.isArray(record.payloadJson)
      ? (record.payloadJson as Record<string, unknown>)
      : {};

  return {
    eventId: record.id,
    eventType: record.eventType as RealtimeEventName,
    tenantId: record.tenantId,
    aggregateId: record.aggregateId,
    occurredAt: record.createdAt.toISOString(),
    payload,
  };
}

export function extractConversationIdFromEnvelope(envelope: RealtimeEventEnvelope): string | null {
  const fromPayload = envelope.payload['conversationId'];
  if (typeof fromPayload === 'string' && fromPayload.length > 0) {
    return fromPayload;
  }
  if (envelope.eventType.startsWith('conversation.')) {
    return envelope.aggregateId;
  }
  return null;
}

export function buildMessagePreview(
  type: string,
  payloadJson: Prisma.JsonValue | Record<string, unknown>,
  templateName?: string | null,
): string {
  const record =
    typeof payloadJson === 'object' && payloadJson !== null && !Array.isArray(payloadJson)
      ? (payloadJson as Record<string, unknown>)
      : {};

  let text: string;
  if (type === 'TEMPLATE') {
    const name =
      templateName ?? (typeof record['templateName'] === 'string' ? record['templateName'] : '');
    text = name ? `[Template] ${name}` : '[Template message]';
  } else if (typeof record['body'] === 'string') {
    text = record['body'];
  } else if (
    typeof record['text'] === 'object' &&
    record['text'] !== null &&
    typeof (record['text'] as Record<string, unknown>)['body'] === 'string'
  ) {
    text = String((record['text'] as Record<string, unknown>)['body']);
  } else if (typeof record['caption'] === 'string' && record['caption'].trim().length > 0) {
    text = `[${type}] ${record['caption']}`;
  } else {
    text = `[${type}]`;
  }

  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= 240) {
    return normalized;
  }
  return `${normalized.slice(0, 237)}...`;
}
