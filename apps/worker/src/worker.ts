import 'dotenv/config';
import { Redis } from 'ioredis';
import type { ConnectionOptions } from 'bullmq';
import { getSharedDatabaseService } from '@whatsapp-saas/database';
import { parseWorkerEnv } from './config/env.js';
import { createWorkerLogger } from './logger.js';
import { registerBootstrapWorker } from './queues/bootstrap.queue.js';
import { registerMetaWebhookWorker } from './queues/meta-webhook.queue.js';

async function bootstrap(): Promise<void> {
  const env = parseWorkerEnv();
  const logger = createWorkerLogger(env.LOG_LEVEL);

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
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Worker graceful shutdown initiated');

    const timer = setTimeout(() => {
      logger.error('Worker forced exit after shutdown timeout');
      process.exit(1);
    }, env.WORKER_SHUTDOWN_TIMEOUT_MS);
    timer.unref();

    try {
      await Promise.all([bootstrapWorker.close(), metaWebhookWorker.close()]);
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
