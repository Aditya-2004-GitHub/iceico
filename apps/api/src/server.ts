import 'dotenv/config';
import { getSharedDatabaseService, type DatabaseService } from '@whatsapp-saas/database';
import { parseApiEnv } from './config/env.js';
import { createLogger } from './common/logger/logger.js';
import { createApp } from './app.js';

const env = parseApiEnv();
const logger = createLogger(env.LOG_LEVEL, 'api');

const db: DatabaseService | undefined = env.DATABASE_URL
  ? getSharedDatabaseService({ databaseUrl: env.DATABASE_URL, logger })
  : undefined;

const app = createApp({
  env,
  logger,
  readinessChecker: db
    ? {
        checkPostgres: () => db.checkHealth(),
        checkRedis: async (url) => {
          const { checkRedisReadiness } = await import('./infrastructure/redis.js');
          return checkRedisReadiness(url);
        },
      }
    : undefined,
});

const server = app.listen(env.API_PORT, () => {
  logger.info(
    { port: env.API_PORT, environment: env.NODE_ENV },
    'WhatsApp SaaS API server started',
  );
});

let isShuttingDown = false;

function shutdown(signal: string): void {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  logger.info({ signal }, 'Graceful shutdown initiated');

  server.close((err) => {
    if (err) {
      logger.error({ err }, 'Error during HTTP server shutdown');
      process.exit(1);
    }

    const closeDb = db ? db.disconnect() : Promise.resolve();
    closeDb
      .then(() => {
        logger.info('HTTP server and database closed cleanly');
        process.exit(0);
      })
      .catch((dbErr) => {
        logger.error({ err: dbErr }, 'Error during database disconnect');
        process.exit(1);
      });
  });

  setTimeout(() => {
    logger.error('Forced shutdown after timeout');
    process.exit(1);
  }, 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
