import 'dotenv/config';
import { Redis } from 'ioredis';
import type { ConnectionOptions } from 'bullmq';
import { getSharedDatabaseService, type DatabaseService } from '@whatsapp-saas/database';
import { parseWorkerEnv } from './config/env.js';
import { createWorkerLogger } from './logger.js';
import { registerBootstrapWorker } from './queues/bootstrap.queue.js';

async function bootstrap(): Promise<void> {
  const env = parseWorkerEnv();
  const logger = createWorkerLogger(env.LOG_LEVEL);

  const db: DatabaseService | undefined = env.DATABASE_URL
    ? getSharedDatabaseService({ databaseUrl: env.DATABASE_URL, logger })
    : undefined;

  if (db) {
    await db.connect();
  }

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

  const worker = registerBootstrapWorker(
    redis as unknown as ConnectionOptions,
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
      await worker.close();
      await redis.quit();
      if (db) {
        await db.disconnect();
      }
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
