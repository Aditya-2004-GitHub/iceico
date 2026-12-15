import { randomUUID } from 'node:crypto';
import { UnrecoverableError, Worker, type ConnectionOptions } from 'bullmq';
import {
  type DatabaseService,
  MediaOrigin,
  MediaProcessingStatus,
  MediaScanStatus,
  MediaType,
  MessageDirection,
  MessageType,
  type Prisma,
} from '@whatsapp-saas/database';
import { QUEUE_NAMES } from '@whatsapp-saas/shared-config';
import type { InboundMediaJobPayload } from '@whatsapp-saas/shared-types';
import type { WorkerLogger } from '../logger.js';
import {
  validateAndStreamInboundMediaToStorage,
  type InboundMediaLimits,
} from '../media/inbound-media-stream.js';
import type { MediaStorageService } from '../media/media-storage.service.js';
import {
  decryptWorkerMetaCredential,
  WorkerMetaSendError,
  type WorkerMetaSender,
} from '../meta/meta-sender.js';
import {
  buildWorkerOutboxCreateInput,
  type WorkerOutboxRecord,
  type WorkerRealtimePublisher,
} from '../realtime/outbox-publisher.js';
import { runWithWorkerTenantContext } from './bootstrap.queue.js';
import type { InboundMediaQueueDispatcher } from './meta-webhook.queue.js';

export type InboundMediaProcessOutcome = 'processed' | 'skipped_idempotent' | 'failed_permanent';

export interface InboundMediaWorkerConfig {
  nodeEnv: string;
  metaAppId?: string;
  encryptionSecret: string;
  previousEncryptionSecret?: string;
  testAccessToken?: string;
  testWabaId?: string;
  maxAttempts?: number;
  malwareScanEnabled: boolean;
  mediaStorage: MediaStorageService;
  limits: InboundMediaLimits;
}

function sanitizeFailureMessage(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/https?:\/\/\S+/gi, '[URL_REDACTED]')
    .slice(0, 480);
}

function mapMessageTypeToMediaType(type: MessageType): MediaType | null {
  if (type === MessageType.IMAGE) return MediaType.IMAGE;
  if (type === MessageType.DOCUMENT) return MediaType.DOCUMENT;
  if (type === MessageType.VIDEO) return MediaType.VIDEO;
  return null;
}

function extractInboundProviderMedia(
  mediaType: MediaType,
  payloadJson: Prisma.JsonValue,
): { metaMediaId: string | null; originalFilename: string | null } {
  if (typeof payloadJson !== 'object' || payloadJson === null || Array.isArray(payloadJson)) {
    return { metaMediaId: null, originalFilename: null };
  }
  const root = payloadJson as Record<string, unknown>;
  const key = mediaType.toLowerCase();
  const obj =
    typeof root[key] === 'object' && root[key] !== null && !Array.isArray(root[key])
      ? (root[key] as Record<string, unknown>)
      : null;
  if (!obj) {
    return { metaMediaId: null, originalFilename: null };
  }
  const metaMediaId =
    typeof obj['id'] === 'string' && obj['id'].trim().length > 0 ? obj['id'].trim() : null;
  const originalFilename =
    mediaType === MediaType.DOCUMENT &&
    typeof obj['filename'] === 'string' &&
    obj['filename'].trim().length > 0
      ? obj['filename'].trim()
      : null;
  return { metaMediaId, originalFilename };
}

async function recordInboundMediaFailureEvent(params: {
  db: DatabaseService;
  tenantId: string;
  messageId: string;
  status: MessageType | unknown;
  failureCode: string;
  failureMessage: string;
  source: string;
}): Promise<void> {
  await runWithWorkerTenantContext(params.db, params.tenantId, async (tx) => {
    const msg = await tx.message.findFirst({
      where: { id: params.messageId, tenantId: params.tenantId },
      select: { id: true, status: true },
    });
    if (!msg) return;
    await tx.messageEvent.create({
      data: {
        tenantId: params.tenantId,
        messageId: msg.id,
        previousStatus: msg.status,
        eventType: msg.status,
        source: params.source,
        payloadJson: {
          code: params.failureCode.slice(0, 64),
          message: sanitizeFailureMessage(params.failureMessage),
        } as Prisma.InputJsonValue,
      },
    });
  });
}

export async function processInboundMediaJob(
  db: DatabaseService,
  jobData: InboundMediaJobPayload,
  sender: WorkerMetaSender,
  config: InboundMediaWorkerConfig,
  logger: WorkerLogger,
  realtimePublisher?: WorkerRealtimePublisher,
  attemptNumber = 1,
): Promise<{ outcome: InboundMediaProcessOutcome }> {
  const maxAttempts = config.maxAttempts ?? 5;

  if (!sender.getMediaMetadata || !sender.downloadMediaStream) {
    throw new UnrecoverableError('Worker Meta sender does not support inbound media retrieval');
  }

  // 1. Load trusted message, phoneNumber, and WABA under tenant RLS context
  const message = await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) =>
    tx.message.findFirst({
      where: {
        id: jobData.messageId,
        tenantId: jobData.tenantId,
        direction: MessageDirection.INBOUND,
      },
      include: {
        phoneNumber: {
          select: { id: true, tenantId: true, wabaId: true, metaPhoneNumberId: true },
        },
        waba: { select: { id: true, tenantId: true, metaWabaId: true, credentialRef: true } },
      },
    }),
  );

  if (!message) {
    logger.info(
      { tenantId: jobData.tenantId, messageId: jobData.messageId },
      'Inbound media message not found for tenant; skipping',
    );
    return { outcome: 'skipped_idempotent' };
  }

  if (message.mediaAssetId !== null) {
    logger.info(
      { tenantId: jobData.tenantId, messageId: message.id, mediaAssetId: message.mediaAssetId },
      'Inbound message already has MediaAsset attached; skipping idempotently',
    );
    return { outcome: 'skipped_idempotent' };
  }

  const mediaType = mapMessageTypeToMediaType(message.type);
  if (!mediaType) {
    logger.info(
      { tenantId: jobData.tenantId, messageId: message.id, type: message.type },
      'Inbound message type does not use MediaAsset pipeline; skipping',
    );
    return { outcome: 'skipped_idempotent' };
  }

  if (
    !message.phoneNumber ||
    !message.waba ||
    message.phoneNumber.tenantId !== jobData.tenantId ||
    message.waba.tenantId !== jobData.tenantId ||
    message.phoneNumber.wabaId !== message.waba.id
  ) {
    await recordInboundMediaFailureEvent({
      db,
      tenantId: jobData.tenantId,
      messageId: message.id,
      status: message.status,
      failureCode: 'MISSING_SENDER_ASSET',
      failureMessage: 'Missing or mismatched tenant phone number / WABA association',
      source: 'media_worker_permanent',
    });
    throw new UnrecoverableError('Missing or mismatched phone number / WABA association');
  }

  const { metaMediaId, originalFilename } = extractInboundProviderMedia(
    mediaType,
    message.payloadJson,
  );
  if (!metaMediaId) {
    await recordInboundMediaFailureEvent({
      db,
      tenantId: jobData.tenantId,
      messageId: message.id,
      status: message.status,
      failureCode: 'MEDIA_ID_MISSING',
      failureMessage: 'Inbound media webhook payload is missing provider media ID',
      source: 'media_worker_permanent',
    });
    throw new UnrecoverableError('Inbound media message missing provider media ID');
  }

  // 2. Resolve Meta credential (preserving dev test override & encrypted DB credential)
  const isDevOrTest = config.nodeEnv === 'development' || config.nodeEnv === 'test';
  const hasTestToken = Boolean(config.testAccessToken);
  const wabaIdsMatch = Boolean(config.testWabaId && config.testWabaId === message.waba.metaWabaId);
  const devTestOverride =
    isDevOrTest && hasTestToken && wabaIdsMatch ? config.testAccessToken : null;

  const accessToken =
    devTestOverride ??
    decryptWorkerMetaCredential(
      message.waba.credentialRef,
      config.encryptionSecret,
      config.previousEncryptionSecret,
    );

  if (!accessToken) {
    await recordInboundMediaFailureEvent({
      db,
      tenantId: jobData.tenantId,
      messageId: message.id,
      status: message.status,
      failureCode: 'META_CREDENTIAL_UNAVAILABLE',
      failureMessage: 'WABA credential is missing or invalid',
      source: 'media_worker_permanent',
    });
    throw new UnrecoverableError('WABA credential unavailable');
  }

  const specLimits = config.limits;
  const maxBytes =
    mediaType === MediaType.IMAGE
      ? specLimits.maxImageBytes
      : mediaType === MediaType.DOCUMENT
        ? specLimits.maxDocumentBytes
        : specLimits.maxVideoBytes;

  let uploadedStorageKey: string | null = null;
  try {
    // 3. Always fetch fresh metadata (5-minute temporary URL must not be cached)
    const metadata = await sender.getMediaMetadata({
      mediaId: metaMediaId,
      accessToken,
    });

    // 4. Stream download with host validation, safe redirects, and size/signature/SHA-256 validation
    const download = await sender.downloadMediaStream({
      url: metadata.url,
      accessToken,
      maxBytes,
    });

    const stored = await validateAndStreamInboundMediaToStorage({
      tenantId: jobData.tenantId,
      mediaType,
      sourceStream: download.stream,
      storage: config.mediaStorage,
      limits: specLimits,
      contentLength: download.contentLength ?? metadata.fileSize,
      expectedMetaMime: metadata.mimeType,
      expectedSha256: metadata.sha256,
      originalFilename,
    });
    uploadedStorageKey = stored.storageKey;

    // 5. Short final transaction: lock Message, recheck mediaAssetId === null, create MediaAsset & OutboxEvent
    const scanStatus = config.malwareScanEnabled
      ? MediaScanStatus.PENDING
      : MediaScanStatus.SKIPPED;

    const txResult = await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
      const lockedRows = await tx.$queryRaw<Array<{ id: string; media_asset_id: string | null }>>`
        SELECT id, media_asset_id
        FROM messages
        WHERE id = ${message.id}::uuid
          AND tenant_id = ${jobData.tenantId}::uuid
        FOR UPDATE
      `;
      const locked = lockedRows[0];
      if (!locked || locked.media_asset_id !== null) {
        return { attached: false as const, outboxEvents: [] as WorkerOutboxRecord[] };
      }

      const asset = await tx.mediaAsset.create({
        data: {
          tenantId: jobData.tenantId,
          origin: MediaOrigin.META_INBOUND,
          mediaType,
          mimeType: stored.mimeType,
          originalFilename: stored.originalFilename,
          storageKey: stored.storageKey,
          fileSize: stored.fileSize,
          checksumSha256: stored.checksumSha256,
          processingStatus: MediaProcessingStatus.READY,
          scanStatus,
          uploadedByUserId: null,
        },
        select: { id: true, updatedAt: true },
      });

      const updatedMsg = await tx.message.update({
        where: { id: message.id },
        data: { mediaAssetId: asset.id },
        select: {
          id: true,
          conversationId: true,
          status: true,
          mediaAssetId: true,
          updatedAt: true,
        },
      });

      await tx.messageEvent.create({
        data: {
          tenantId: jobData.tenantId,
          messageId: message.id,
          previousStatus: message.status,
          eventType: message.status,
          source: 'media_worker_ready',
          payloadJson: {
            mediaAssetId: asset.id,
            mediaType,
            mimeType: stored.mimeType,
            fileSize: stored.fileSize,
          } as Prisma.InputJsonValue,
        },
      });

      const outboxEvents: WorkerOutboxRecord[] = [
        await tx.outboxEvent.create({
          data: buildWorkerOutboxCreateInput(
            jobData.tenantId,
            'message.status.updated',
            updatedMsg.id,
            {
              conversationId: updatedMsg.conversationId,
              messageId: updatedMsg.id,
              status: updatedMsg.status,
              mediaAssetId: updatedMsg.mediaAssetId,
              updatedAt: (updatedMsg.updatedAt ?? new Date()).toISOString(),
            },
          ),
        }),
      ];

      return { attached: true as const, mediaAssetId: asset.id, outboxEvents };
    });

    if (!txResult.attached) {
      // Another worker won the race; clean up this worker's redundant uploaded object
      await config.mediaStorage.deleteObject(uploadedStorageKey).catch((cleanupErr) => {
        logger.error(
          {
            tenantId: jobData.tenantId,
            messageId: message.id,
            errName: cleanupErr instanceof Error ? cleanupErr.name : 'UnknownError',
          },
          'Failed to clean up losing worker inbound media object',
        );
      });
      return { outcome: 'skipped_idempotent' };
    }

    if (realtimePublisher && txResult.outboxEvents.length > 0) {
      await realtimePublisher.publishOutboxEvents(jobData.tenantId, txResult.outboxEvents);
    }

    logger.info(
      {
        tenantId: jobData.tenantId,
        messageId: message.id,
        mediaAssetId: txResult.mediaAssetId,
        mediaType,
        fileSize: stored.fileSize,
        scanStatus,
      },
      'Processed inbound WhatsApp media message and attached MediaAsset',
    );

    return { outcome: 'processed' };
  } catch (err) {
    if (uploadedStorageKey) {
      await config.mediaStorage.deleteObject(uploadedStorageKey).catch((cleanupErr) => {
        logger.error(
          {
            tenantId: jobData.tenantId,
            messageId: message.id,
            errName: cleanupErr instanceof Error ? cleanupErr.name : 'UnknownError',
          },
          'Failed to clean up orphaned inbound media object after database error',
        );
      });
    }

    if (err instanceof UnrecoverableError) {
      throw err;
    }

    const sendErr = err instanceof WorkerMetaSendError ? err : null;
    const isPermanent = sendErr?.category === 'PERMANENT' || attemptNumber >= maxAttempts;
    const failureCode = sendErr?.providerCode ?? sendErr?.code ?? 'INBOUND_MEDIA_FAILED';
    const failureMessage = sanitizeFailureMessage(
      err instanceof Error ? err.message : 'Inbound media processing failed',
    );

    await recordInboundMediaFailureEvent({
      db,
      tenantId: jobData.tenantId,
      messageId: message.id,
      status: message.status,
      failureCode,
      failureMessage,
      source: isPermanent ? 'media_worker_permanent' : 'media_worker_retry',
    });

    if (isPermanent) {
      logger.error(
        {
          tenantId: jobData.tenantId,
          messageId: message.id,
          failureCode,
          attemptNumber,
        },
        'Permanent failure processing inbound WhatsApp media',
      );
      throw new UnrecoverableError(failureMessage);
    }

    logger.warn(
      {
        tenantId: jobData.tenantId,
        messageId: message.id,
        failureCode,
        attemptNumber,
      },
      'Transient failure processing inbound WhatsApp media; scheduled for retry',
    );
    throw err;
  }
}

export async function recoverPendingInboundMediaRequests(
  db: DatabaseService,
  tenantId: string,
  dispatcher: InboundMediaQueueDispatcher,
  logger: WorkerLogger,
  limit = 50,
): Promise<{ recovered: number; failed: number }> {
  const pending = await runWithWorkerTenantContext(db, tenantId, (tx) =>
    tx.outboxEvent.findMany({
      where: {
        tenantId,
        eventType: 'media.inbound.requested',
        publishedAt: null,
      },
      orderBy: [{ createdAt: 'asc' }],
      take: limit,
      select: { id: true, tenantId: true, aggregateId: true },
    }),
  );

  let recovered = 0;
  let failed = 0;
  for (const row of pending) {
    try {
      await dispatcher.enqueue(
        { tenantId: row.tenantId, messageId: row.aggregateId },
        { jobId: `inbound-media-${row.aggregateId}` },
      );
      await runWithWorkerTenantContext(db, row.tenantId, (tx) =>
        tx.outboxEvent.updateMany({
          where: { id: row.id, tenantId: row.tenantId, publishedAt: null },
          data: { publishedAt: new Date() },
        }),
      );
      recovered += 1;
    } catch (err) {
      failed += 1;
      logger.warn(
        {
          tenantId: row.tenantId,
          messageId: row.aggregateId,
          errName: err instanceof Error ? err.name : 'UnknownError',
        },
        'Failed to recover pending inbound media outbox request',
      );
    }
  }
  return { recovered, failed };
}

export const RELEASE_LOCK_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
else
  return 0
end
`;

export interface RecoveryLockRedis {
  set: (
    key: string,
    value: string,
    pxToken: 'PX',
    ttlMs: number,
    nxToken: 'NX',
  ) => Promise<string | null>;
  eval: (script: string, numKeys: number, ...args: string[]) => Promise<unknown>;
}

export async function runInboundMediaRecoverySweep(params: {
  db: DatabaseService;
  redis: RecoveryLockRedis;
  dispatcher: InboundMediaQueueDispatcher;
  logger: WorkerLogger;
  lockKey?: string;
  lockTtlMs?: number;
  tenantBatchSize?: number;
  perTenantLimit?: number;
}): Promise<{
  acquired: boolean;
  tenantsScanned: number;
  recovered: number;
  failed: number;
}> {
  const lockKey = params.lockKey ?? 'lock:media:inbound:recovery';
  const lockTtlMs = params.lockTtlMs ?? 25_000;
  const tenantBatchSize = params.tenantBatchSize ?? 50;
  const perTenantLimit = params.perTenantLimit ?? 50;
  const ownerToken = randomUUID();

  let lockResult: string | null;
  try {
    lockResult = await params.redis.set(lockKey, ownerToken, 'PX', lockTtlMs, 'NX');
  } catch (err) {
    params.logger.warn(
      { errName: err instanceof Error ? err.name : 'UnknownError' },
      'Unable to acquire Redis lock for inbound media recovery sweep',
    );
    return { acquired: false, tenantsScanned: 0, recovered: 0, failed: 0 };
  }

  if (lockResult !== 'OK') {
    return { acquired: false, tenantsScanned: 0, recovered: 0, failed: 0 };
  }

  let tenantsScanned = 0;
  let recovered = 0;
  let failed = 0;

  try {
    let cursorId: string | undefined;
    while (true) {
      const tenants = await params.db.client.tenant.findMany({
        where: { status: 'ACTIVE' },
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
        orderBy: [{ id: 'asc' }],
        take: tenantBatchSize,
        select: { id: true },
      });
      if (tenants.length === 0) break;

      for (const tenant of tenants) {
        tenantsScanned += 1;
        const res = await recoverPendingInboundMediaRequests(
          params.db,
          tenant.id,
          params.dispatcher,
          params.logger,
          perTenantLimit,
        );
        recovered += res.recovered;
        failed += res.failed;
      }

      if (tenants.length < tenantBatchSize) break;
      cursorId = tenants[tenants.length - 1]!.id;
    }

    if (recovered > 0 || failed > 0) {
      params.logger.info(
        { tenantsScanned, recovered, failed },
        'Completed inbound media outbox recovery sweep',
      );
    }

    return { acquired: true, tenantsScanned, recovered, failed };
  } finally {
    await params.redis.eval(RELEASE_LOCK_LUA, 1, lockKey, ownerToken).catch(() => {});
  }
}

export function registerMediaProcessingWorker(
  connection: ConnectionOptions,
  db: DatabaseService,
  sender: WorkerMetaSender,
  config: InboundMediaWorkerConfig,
  concurrency: number,
  logger: WorkerLogger,
  realtimePublisher?: WorkerRealtimePublisher,
): Worker<InboundMediaJobPayload> {
  const worker = new Worker<InboundMediaJobPayload>(
    QUEUE_NAMES.MEDIA_PROCESSING,
    async (job) => {
      const maxAttempts = typeof job.opts.attempts === 'number' ? job.opts.attempts : 5;
      await processInboundMediaJob(
        db,
        job.data,
        sender,
        { ...config, maxAttempts },
        logger,
        realtimePublisher,
        job.attemptsMade + 1,
      );
    },
    {
      connection,
      concurrency,
      settings: {
        backoffStrategy: (attemptsMade: number) => {
          const base = Math.min(2_000 * Math.pow(2, Math.max(0, attemptsMade - 1)), 60_000);
          const jitter = Math.floor(Math.random() * 500);
          return base + jitter;
        },
      },
    },
  );

  worker.on('error', (err) => {
    logger.error({ err, queue: QUEUE_NAMES.MEDIA_PROCESSING }, 'Media processing worker error');
  });

  return worker;
}
