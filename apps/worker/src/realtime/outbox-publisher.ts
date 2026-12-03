import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { DatabaseService, Prisma } from '@whatsapp-saas/database';
import { REALTIME_PUBSUB_CHANNEL } from '@whatsapp-saas/shared-config';
import type { RealtimeEventEnvelope, RealtimeEventName } from '@whatsapp-saas/shared-types';
import type { WorkerLogger } from '../logger.js';

export interface WorkerOutboxRecord {
  id: string;
  tenantId: string;
  eventType: string;
  aggregateId: string;
  payloadJson: Prisma.JsonValue;
  createdAt: Date;
}

export interface WorkerRealtimePublisher {
  publishOutboxEvents(tenantId: string, events: WorkerOutboxRecord[]): Promise<void>;
}

export function buildWorkerOutboxCreateInput(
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

export function buildWorkerMessagePreview(type: string, bodyText: string): string {
  const normalized = bodyText.replace(/\s+/g, ' ').trim();
  const base = normalized.length > 0 ? normalized : `[${type}]`;
  return base.length <= 240 ? base : `${base.slice(0, 237)}...`;
}

export function createRedisWorkerRealtimePublisher(
  redis: Redis,
  db: DatabaseService,
  logger: WorkerLogger,
): WorkerRealtimePublisher {
  return {
    async publishOutboxEvents(tenantId: string, events: WorkerOutboxRecord[]): Promise<void> {
      if (events.length === 0) return;
      try {
        for (const record of events) {
          const payload =
            typeof record.payloadJson === 'object' &&
            record.payloadJson !== null &&
            !Array.isArray(record.payloadJson)
              ? (record.payloadJson as Record<string, unknown>)
              : {};
          const envelope: RealtimeEventEnvelope = {
            eventId: record.id,
            eventType: record.eventType as RealtimeEventName,
            tenantId: record.tenantId,
            aggregateId: record.aggregateId,
            occurredAt: record.createdAt.toISOString(),
            payload,
          };
          await redis.publish(REALTIME_PUBSUB_CHANNEL, JSON.stringify(envelope));
        }

        const ids = events.map((e) => e.id);
        await db.withTenantContext(tenantId, async (tx) => {
          await tx.outboxEvent.updateMany({
            where: { tenantId, id: { in: ids }, publishedAt: null },
            data: { publishedAt: new Date() },
          });
        });
      } catch (err) {
        logger.warn(
          {
            tenantId,
            eventCount: events.length,
            errName: err instanceof Error ? err.name : 'UnknownError',
          },
          'Failed to publish worker outbox events to Redis pubsub',
        );
      }
    },
  };
}
