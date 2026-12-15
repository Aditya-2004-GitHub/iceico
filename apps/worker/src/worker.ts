import dotenv from 'dotenv';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootEnvPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.env');
dotenv.config({
  path: existsSync(resolve(process.cwd(), '.env')) ? resolve(process.cwd(), '.env') : rootEnvPath,
});
import { Redis } from 'ioredis';
import { Queue, type ConnectionOptions } from 'bullmq';
import { getSharedDatabaseService } from '@whatsapp-saas/database';
import { QUEUE_NAMES } from '@whatsapp-saas/shared-config';
import type {
  InboundMediaJobPayload,
  OutboundMessageJobPayload,
} from '@whatsapp-saas/shared-types';
import { parseWorkerEnv } from './config/env.js';
import { createWorkerLogger } from './logger.js';
import { registerBootstrapWorker } from './queues/bootstrap.queue.js';
import { registerMetaWebhookWorker } from './queues/meta-webhook.queue.js';
import {
  registerMediaProcessingWorker,
  runInboundMediaRecoverySweep,
} from './queues/media-processing.queue.js';
import { createWorkerMetaSender } from './meta/meta-sender.js';
import { createWorkerMediaStorageService } from './media/media-storage.service.js';
import {
  registerOutboundMessageWorker,
  type TenantRateLimiter,
} from './queues/outbound-message.queue.js';
import {
  registerCampaignDispatchWorker,
  runCampaignDispatchRecoverySweep,
} from './queues/campaign-dispatch.queue.js';
import { createRedisWorkerRealtimePublisher } from './realtime/outbox-publisher.js';

async function bootstrap(): Promise<void> {
  const env = parseWorkerEnv();
  const logger = createWorkerLogger(env.LOG_LEVEL);

  logger.info(
    {
      nodeEnv: env.NODE_ENV,
      metaAppId: env.META_APP_ID ?? null,
      graphApiVersion: env.META_GRAPH_API_VERSION,
      devTestOverrideConfigured: Boolean(env.META_TEST_ACCESS_TOKEN),
      configuredTestWabaId: env.META_TEST_WABA_ID ?? null,
    },
    'Worker Meta configuration loaded',
  );
  if (env.META_TEST_ACCESS_TOKEN && !env.META_TEST_WABA_ID) {
    logger.warn(
      'META_TEST_ACCESS_TOKEN is set without META_TEST_WABA_ID; dev token override will not match any WABA',
    );
  }

  const db = getSharedDatabaseService({ databaseUrl: env.APP_DATABASE_URL, logger });
  await db.connect();
  await db.verifyRole('app_user');

  const redis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    lazyConnect: true,
  });

  redis.on('error', (err) => {
    logger.error({ err }, 'Redis connection error');
  });

  await redis.connect();
  const pong = await redis.ping();
  logger.info({ pong, concurrency: env.WORKER_CONCURRENCY }, 'Worker connected to Redis');

  const realtimePublisher = createRedisWorkerRealtimePublisher(redis, db, logger);
  const metaSender = createWorkerMetaSender(env.META_GRAPH_API_VERSION);
  const mediaStorage = createWorkerMediaStorageService(env);

  const mediaProcessingQueue = new Queue<InboundMediaJobPayload>(QUEUE_NAMES.MEDIA_PROCESSING, {
    connection: redis as unknown as ConnectionOptions,
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 2_000 },
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    },
  });
  const inboundMediaDispatcher = {
    enqueue: async (payload: InboundMediaJobPayload, options?: { jobId?: string }) => {
      await mediaProcessingQueue.add('process-inbound-media', payload, {
        jobId: options?.jobId ?? `inbound-media-${payload.messageId}`,
      });
    },
  };

  const bootstrapWorker = registerBootstrapWorker(
    redis as unknown as ConnectionOptions,
    env.WORKER_CONCURRENCY,
    logger,
  );
  const metaWebhookWorker = registerMetaWebhookWorker(
    redis as unknown as ConnectionOptions,
    db,
    env.WORKER_CONCURRENCY,
    logger,
    realtimePublisher,
    inboundMediaDispatcher,
  );
  const mediaProcessingWorker = registerMediaProcessingWorker(
    redis as unknown as ConnectionOptions,
    db,
    metaSender,
    {
      nodeEnv: env.NODE_ENV,
      metaAppId: env.META_APP_ID,
      encryptionSecret: env.META_TOKEN_ENCRYPTION_KEY ?? env.ACCESS_TOKEN_SECRET,
      previousEncryptionSecret: env.META_TOKEN_ENCRYPTION_KEY_PREVIOUS,
      testAccessToken: env.META_TEST_ACCESS_TOKEN,
      testWabaId: env.META_TEST_WABA_ID,
      malwareScanEnabled: env.MEDIA_MALWARE_SCAN_ENABLED,
      mediaStorage,
      limits: {
        maxImageBytes: env.MEDIA_MAX_IMAGE_BYTES,
        maxDocumentBytes: env.MEDIA_MAX_DOCUMENT_BYTES,
        maxVideoBytes: env.MEDIA_MAX_VIDEO_BYTES,
      },
    },
    env.WORKER_CONCURRENCY,
    logger,
    realtimePublisher,
  );
  const rateLimitLua = `
    local count = redis.call('INCR', KEYS[1])
    if count == 1 then
      redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
    end
    return count
  `;
  const tenantRateLimiter: TenantRateLimiter = {
    consume: async (tenantId: string) => {
      const bucket = Math.floor(Date.now() / 60_000);
      const key = `rl:outbound:msg:${tenantId}:${bucket}`;
      const count = Number(await redis.eval(rateLimitLua, 1, key, '65'));
      return { allowed: count <= env.WORKER_TENANT_RATE_MAX_PER_MIN, retryAfterMs: 5_000 };
    },
  };
  const outboundMessageWorker = registerOutboundMessageWorker(
    redis as unknown as ConnectionOptions,
    db,
    metaSender,
    {
      nodeEnv: env.NODE_ENV,
      metaAppId: env.META_APP_ID,
      encryptionSecret: env.META_TOKEN_ENCRYPTION_KEY ?? env.ACCESS_TOKEN_SECRET,
      previousEncryptionSecret: env.META_TOKEN_ENCRYPTION_KEY_PREVIOUS,
      testAccessToken: env.META_TEST_ACCESS_TOKEN,
      testWabaId: env.META_TEST_WABA_ID,
      mediaStorage,
    },
    env.WORKER_CONCURRENCY,
    logger,
    tenantRateLimiter,
    realtimePublisher,
  );

  const runRecovery = () =>
    void runInboundMediaRecoverySweep({
      db,
      redis,
      dispatcher: inboundMediaDispatcher,
      logger,
    }).catch((err) => {
      logger.warn(
        { errName: err instanceof Error ? err.name : 'UnknownError' },
        'Inbound media recovery sweep failed',
      );
    });
  runRecovery();
  const inboundMediaRecoveryTimer = setInterval(runRecovery, 30_000);
  inboundMediaRecoveryTimer.unref();
  const campaignOutboundQueue = new Queue<OutboundMessageJobPayload>(
    QUEUE_NAMES.OUTBOUND_MESSAGES,
    {
      connection: redis as unknown as ConnectionOptions,
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 2_000 },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 5000 },
      },
    },
  );
  const campaignDispatch = registerCampaignDispatchWorker(
    redis as unknown as ConnectionOptions,
    db,
    env.WORKER_CONCURRENCY,
    logger,
    {
      enqueue: async (payload, options) => {
        await campaignOutboundQueue.add('send-whatsapp-message', payload, {
          jobId: options?.jobId ?? `out-msg-${payload.messageId}`,
        });
      },
    },
  );

  let shuttingDown = false;
  let activeCampaignRecovery: Promise<void> | null = null;
  const runCampaignRecovery = (): Promise<void> => {
    if (shuttingDown || activeCampaignRecovery) {
      return activeCampaignRecovery ?? Promise.resolve();
    }
    const promise = runCampaignDispatchRecoverySweep({
      db,
      redis,
      dispatcher: campaignDispatch.dispatcher,
      logger,
    })
      .then(() => undefined)
      .catch((err) => {
        logger.warn(
          { errName: err instanceof Error ? err.name : 'UnknownError' },
          'Campaign dispatch recovery sweep failed',
        );
      })
      .finally(() => {
        if (activeCampaignRecovery === promise) {
          activeCampaignRecovery = null;
        }
      });
    activeCampaignRecovery = promise;
    return promise;
  };
  logger.info('Starting immediate campaign dispatch recovery sweep');
  void runCampaignRecovery();
  const campaignRecoveryTimer = setInterval(() => void runCampaignRecovery(), 15_000);
  campaignRecoveryTimer.unref();

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Worker graceful shutdown initiated');
    clearInterval(inboundMediaRecoveryTimer);
    clearInterval(campaignRecoveryTimer);

    const timer = setTimeout(() => {
      logger.error('Worker forced exit after shutdown timeout');
      process.exit(1);
    }, env.WORKER_SHUTDOWN_TIMEOUT_MS);
    timer.unref();

    try {
      if (activeCampaignRecovery) {
        await activeCampaignRecovery;
      }
      await Promise.all([
        bootstrapWorker.close(),
        metaWebhookWorker.close(),
        mediaProcessingWorker.close(),
        outboundMessageWorker.close(),
        campaignDispatch.worker.close(),
      ]);
      await campaignDispatch.closeQueue();
      await mediaProcessingQueue.close();
      await campaignOutboundQueue.close();
      await redis.quit();
      await db.disconnect();
      logger.info('Worker shut down cleanly');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'Error during worker shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

bootstrap().catch((err) => {
  console.error('Worker bootstrap failed:', err);
  process.exit(1);
});
