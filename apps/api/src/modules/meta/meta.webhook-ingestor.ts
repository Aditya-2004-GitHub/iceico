import { createHash } from 'node:crypto';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { Prisma, type DatabaseService, WebhookEventStatus } from '@whatsapp-saas/database';
import { QUEUE_NAMES } from '@whatsapp-saas/shared-config';
import type { MetaWebhookJobPayload } from '@whatsapp-saas/shared-types';
import { ValidationError } from '../../common/errors/app-error.js';
import type { AppLogger } from '../../common/logger/logger.js';

export interface MetaWebhookQueueDispatcher {
  enqueue: (payload: MetaWebhookJobPayload, options?: { jobId?: string }) => Promise<void>;
}

export interface ExtractedMetaWebhookEvent {
  eventKey: string;
  metaWabaId: string | null;
  metaPhoneNumberId: string | null;
  eventType: string;
  eventTimestamp: Date | null;
  payloadJson: Prisma.InputJsonValue;
}

export interface WebhookIngestionResult {
  received: true;
  accepted: number;
  duplicates: number;
  quarantined: number;
  dispatched: number;
  pendingDispatchRecovery: number;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function asString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

function parseUnixTimestamp(raw: unknown): Date | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return null;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    return null;
  }
  return new Date(num * 1000);
}

function stableHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
}

export function extractMetaWebhookEvents(payload: unknown): ExtractedMetaWebhookEvent[] {
  const root = asRecord(payload);
  if (!root || root['object'] !== 'whatsapp_business_account' || !Array.isArray(root['entry'])) {
    throw new ValidationError('Malformed Meta webhook payload');
  }

  const events: ExtractedMetaWebhookEvent[] = [];

  for (const rawEntry of root['entry']) {
    const entry = asRecord(rawEntry);
    if (!entry) {
      throw new ValidationError('Malformed Meta webhook entry');
    }

    const metaWabaId = asString(entry['id']) ?? null;
    const changes = Array.isArray(entry['changes']) ? entry['changes'] : [];

    for (const rawChange of changes) {
      const change = asRecord(rawChange);
      if (!change) continue;

      const field = asString(change['field']) ?? 'unknown';
      const value = asRecord(change['value']);
      if (!value) continue;

      if (field === 'messages') {
        const metadata = asRecord(value['metadata']);
        const metaPhoneNumberId = asString(metadata?.['phone_number_id']) ?? null;
        const messages = Array.isArray(value['messages']) ? value['messages'] : [];
        const statuses = Array.isArray(value['statuses']) ? value['statuses'] : [];

        for (const rawMsg of messages) {
          const msg = asRecord(rawMsg);
          if (!msg) continue;
          const msgId = asString(msg['id']) ?? stableHash(msg);
          events.push({
            eventKey: `msg:${metaWabaId ?? 'none'}:${metaPhoneNumberId ?? 'none'}:${msgId}`.slice(
              0,
              190,
            ),
            metaWabaId,
            metaPhoneNumberId,
            eventType: 'message',
            eventTimestamp: parseUnixTimestamp(msg['timestamp']),
            payloadJson: {
              kind: 'message',
              wabaId: metaWabaId,
              phoneNumberId: metaPhoneNumberId,
              message: msg,
            } as Prisma.InputJsonValue,
          });
        }

        for (const rawStatus of statuses) {
          const st = asRecord(rawStatus);
          if (!st) continue;
          const stId = asString(st['id']) ?? stableHash(st);
          const statusVal = asString(st['status']) ?? 'unknown';
          const tsVal = asString(st['timestamp']) ?? '';
          events.push({
            eventKey:
              `status:${metaWabaId ?? 'none'}:${metaPhoneNumberId ?? 'none'}:${stId}:${statusVal}:${tsVal}`.slice(
                0,
                190,
              ),
            metaWabaId,
            metaPhoneNumberId,
            eventType: 'status',
            eventTimestamp: parseUnixTimestamp(st['timestamp']),
            payloadJson: {
              kind: 'status',
              wabaId: metaWabaId,
              phoneNumberId: metaPhoneNumberId,
              status: st,
            } as Prisma.InputJsonValue,
          });
        }
      } else {
        const eventKey = `${field}:${metaWabaId ?? 'none'}:${stableHash(value)}`.slice(0, 190);
        events.push({
          eventKey,
          metaWabaId,
          metaPhoneNumberId: null,
          eventType: field.slice(0, 80),
          eventTimestamp: null,
          payloadJson: {
            kind: field,
            wabaId: metaWabaId,
            value,
          } as Prisma.InputJsonValue,
        });
      }
    }
  }

  return events;
}

export function createBullMqWebhookDispatcher(
  redisUrl: string,
  logger?: AppLogger,
): {
  dispatcher: MetaWebhookQueueDispatcher;
  close: () => Promise<void>;
} {
  const connection = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    lazyConnect: true,
    enableOfflineQueue: false,
    retryStrategy: (times) => Math.min(times * 500, 5_000),
  });
  connection.on('error', (err) => {
    logger?.warn({ errName: err.name }, 'Meta webhook queue Redis connection error');
  });

  const queue = new Queue<MetaWebhookJobPayload>(QUEUE_NAMES.META_WEBHOOK_EVENTS, {
    connection: connection as unknown as import('bullmq').ConnectionOptions,
    defaultJobOptions: {
      attempts: 5,
      backoff: {
        type: 'exponential',
        delay: 2000,
      },
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    },
  });

  return {
    dispatcher: {
      enqueue: async (payload, options) => {
        if (connection.status === 'wait') {
          await connection.connect();
        }
        await queue.add('process-meta-webhook-event', payload, {
          jobId: options?.jobId ?? `meta-wh-${payload.webhookEventId}`,
        });
      },
    },
    close: async () => {
      await queue.close();
      await connection.quit().catch(() => {
        connection.disconnect();
      });
    },
  };
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

export class MetaWebhookIngestionService {
  constructor(
    private readonly ingestDb: DatabaseService,
    private readonly dispatcher?: MetaWebhookQueueDispatcher,
    private readonly logger?: AppLogger,
  ) {}

  private async resolveTenantForEvent(event: ExtractedMetaWebhookEvent): Promise<{
    tenantId: string | null;
    quarantineReason: string | null;
  }> {
    const client = this.ingestDb.client;

    if (event.metaPhoneNumberId) {
      const phone = await client.phoneNumber.findUnique({
        where: { metaPhoneNumberId: event.metaPhoneNumberId },
        select: {
          id: true,
          tenantId: true,
          waba: {
            select: {
              id: true,
              metaWabaId: true,
              tenantId: true,
            },
          },
        },
      });

      if (!phone) {
        return { tenantId: null, quarantineReason: 'Unknown meta_phone_number_id' };
      }

      if (
        (event.metaWabaId && phone.waba.metaWabaId !== event.metaWabaId) ||
        phone.tenantId !== phone.waba.tenantId
      ) {
        return { tenantId: null, quarantineReason: 'WABA and phone_number_id mismatch' };
      }

      return { tenantId: phone.tenantId, quarantineReason: null };
    }

    if (event.metaWabaId) {
      const waba = await client.whatsappBusinessAccount.findUnique({
        where: { metaWabaId: event.metaWabaId },
        select: { id: true, tenantId: true },
      });
      if (!waba) {
        return { tenantId: null, quarantineReason: 'Unknown meta_waba_id' };
      }
      return { tenantId: waba.tenantId, quarantineReason: null };
    }

    return { tenantId: null, quarantineReason: 'Missing WABA and phone_number_id identifiers' };
  }

  async ingestWebhookPayload(payload: unknown): Promise<WebhookIngestionResult> {
    const events = extractMetaWebhookEvents(payload);

    let accepted = 0;
    let duplicates = 0;
    let quarantined = 0;
    let dispatched = 0;
    let pendingDispatchRecovery = 0;

    for (const event of events) {
      const { tenantId, quarantineReason } = await this.resolveTenantForEvent(event);
      const status = tenantId ? WebhookEventStatus.PENDING : WebhookEventStatus.QUARANTINED;

      let createdId: string;
      try {
        const created = await this.ingestDb.client.webhookEvent.create({
          data: {
            tenantId,
            provider: 'meta',
            eventKey: event.eventKey,
            metaWabaId: event.metaWabaId,
            metaPhoneNumberId: event.metaPhoneNumberId,
            eventType: event.eventType,
            eventTimestamp: event.eventTimestamp,
            status,
            lastError: quarantineReason,
            payloadJson: event.payloadJson,
          },
          select: { id: true },
        });
        createdId = created.id;
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          duplicates += 1;
          continue;
        }
        throw error;
      }

      accepted += 1;

      if (!tenantId) {
        quarantined += 1;
        this.logger?.warn(
          { webhookEventId: createdId, eventType: event.eventType, reason: quarantineReason },
          'Quarantined Meta webhook event with unresolved or conflicting tenant mapping',
        );
        continue;
      }

      if (!this.dispatcher) {
        pendingDispatchRecovery += 1;
        continue;
      }

      try {
        await this.dispatcher.enqueue(
          {
            webhookEventId: createdId,
            tenantId,
            provider: 'meta',
            eventType: event.eventType,
          },
          { jobId: `meta-wh-${createdId}` },
        );

        await this.ingestDb.client.webhookEvent.update({
          where: { id: createdId },
          data: { dispatchedAt: new Date() },
        });
        dispatched += 1;
      } catch (err) {
        pendingDispatchRecovery += 1;
        this.logger?.warn(
          {
            webhookEventId: createdId,
            tenantId,
            eventType: event.eventType,
            errName: err instanceof Error ? err.name : 'UnknownError',
          },
          'Durable webhook event persisted; Redis dispatch failed and awaits recovery',
        );
      }
    }

    return {
      received: true,
      accepted,
      duplicates,
      quarantined,
      dispatched,
      pendingDispatchRecovery,
    };
  }

  /**
   * Reclaims stale PROCESSING events (e.g. after a worker crash) and recovers
   * pending (undispatched) or failed webhook events by re-enqueueing them to BullMQ.
   * Intended for both automatic scheduled recovery and authorized platform-admin recovery.
   */
  async recoverPendingDispatches(
    limit = 50,
    options?: { staleProcessingMs?: number },
  ): Promise<{
    scanned: number;
    recovered: number;
    failed: number;
    staleReclaimed: number;
    staleDeadLettered: number;
  }> {
    if (!this.dispatcher) {
      return { scanned: 0, recovered: 0, failed: 0, staleReclaimed: 0, staleDeadLettered: 0 };
    }

    const staleProcessingMs = options?.staleProcessingMs ?? 5 * 60 * 1000;
    const staleCutoff = new Date(Date.now() - staleProcessingMs);

    const staleCandidates = await this.ingestDb.client.webhookEvent.findMany({
      where: {
        provider: 'meta',
        tenantId: { not: null },
        status: WebhookEventStatus.PROCESSING,
        OR: [
          { processingStartedAt: { lt: staleCutoff } },
          { processingStartedAt: null, receivedAt: { lt: staleCutoff } },
        ],
      },
      orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: { id: true, attemptCount: true },
    });

    let staleReclaimed = 0;
    let staleDeadLettered = 0;

    for (const stale of staleCandidates) {
      if (stale.attemptCount >= 5) {
        const res = await this.ingestDb.client.webhookEvent.updateMany({
          where: { id: stale.id, status: WebhookEventStatus.PROCESSING },
          data: {
            status: WebhookEventStatus.DEAD_LETTER,
            processingStartedAt: null,
            lastError: 'Worker crashed or timed out after max attempts',
          },
        });
        if (res.count === 1) staleDeadLettered += 1;
      } else {
        const res = await this.ingestDb.client.webhookEvent.updateMany({
          where: { id: stale.id, status: WebhookEventStatus.PROCESSING },
          data: {
            status: WebhookEventStatus.FAILED,
            processingStartedAt: null,
            lastError: 'Recovered from stale PROCESSING state after worker crash/timeout',
          },
        });
        if (res.count === 1) staleReclaimed += 1;
      }
    }

    const candidates = await this.ingestDb.client.webhookEvent.findMany({
      where: {
        provider: 'meta',
        tenantId: { not: null },
        OR: [
          { status: WebhookEventStatus.PENDING, dispatchedAt: null },
          { status: WebhookEventStatus.FAILED, attemptCount: { lt: 5 } },
        ],
      },
      orderBy: [{ receivedAt: 'asc' }, { id: 'asc' }],
      take: limit,
      select: {
        id: true,
        tenantId: true,
        eventType: true,
        status: true,
        attemptCount: true,
      },
    });

    let recovered = 0;
    let failed = 0;

    for (const candidate of candidates) {
      if (!candidate.tenantId) continue;
      const recoverySuffix =
        candidate.status === WebhookEventStatus.FAILED ? `-retry-${candidate.attemptCount}` : '';
      try {
        await this.dispatcher.enqueue(
          {
            webhookEventId: candidate.id,
            tenantId: candidate.tenantId,
            provider: 'meta',
            eventType: candidate.eventType,
          },
          { jobId: `meta-wh-${candidate.id}${recoverySuffix}` },
        );
        await this.ingestDb.client.webhookEvent.update({
          where: { id: candidate.id },
          data: { dispatchedAt: new Date() },
        });
        recovered += 1;
      } catch {
        failed += 1;
      }
    }

    return {
      scanned: candidates.length,
      recovered,
      failed,
      staleReclaimed,
      staleDeadLettered,
    };
  }
}
