import dotenv from 'dotenv';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootEnvPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.env');
dotenv.config({
  path: existsSync(resolve(process.cwd(), '.env')) ? resolve(process.cwd(), '.env') : rootEnvPath,
});
import { createDatabaseService, getSharedDatabaseService } from '@whatsapp-saas/database';
import { parseApiEnv } from './config/env.js';
import { createLogger } from './common/logger/logger.js';
import { createApp } from './app.js';
import { checkRedisReadiness } from './infrastructure/redis.js';
import { createMailAdapter } from './infrastructure/mail/mail.adapter.js';
import {
  createBullMqWebhookDispatcher,
  MetaWebhookIngestionService,
} from './modules/meta/meta.webhook-ingestor.js';
import { createBullMqOutboundDispatcher } from './modules/messages/messages.dispatcher.js';
import { MessagesRepository } from './modules/messages/messages.repository.js';
import { createBullMqCampaignDispatchDispatcher } from './modules/campaigns/campaigns.dispatcher.js';
import { CampaignsRepository } from './modules/campaigns/campaigns.repository.js';
import type { RealtimeEventPublisher } from './realtime/realtime.events.js';
import { createRealtimeGateway, type RealtimeGateway } from './realtime/socket.server.js';
import { runTenantRecoverySweep } from './recovery.js';

async function bootstrap(): Promise<void> {
  const env = parseApiEnv();
  const logger = createLogger(env.LOG_LEVEL, 'api');
  logger.info(
    {
      nodeEnv: env.NODE_ENV,
      metaAppId: env.META_APP_ID ?? null,
      graphApiVersion: env.META_GRAPH_API_VERSION,
      devTestOverrideConfigured: Boolean(env.META_TEST_ACCESS_TOKEN),
      configuredTestWabaId: env.META_TEST_WABA_ID ?? null,
    },
    'API Meta configuration loaded',
  );

  const db = getSharedDatabaseService({ databaseUrl: env.APP_DATABASE_URL, logger });
  const authAuditDb = createDatabaseService({
    databaseUrl: env.AUTH_DATABASE_URL,
    logger,
    maxPoolSize: 3,
  });
  const platformAdminDb = createDatabaseService({
    databaseUrl: env.PLATFORM_ADMIN_DATABASE_URL,
    logger,
    maxPoolSize: 3,
  });
  const ingestDb = createDatabaseService({
    databaseUrl: env.INGEST_DATABASE_URL,
    logger,
    maxPoolSize: 5,
  });

  await db.connect();
  await db.verifyRole('app_user');
  await authAuditDb.connect();
  await authAuditDb.verifyRole('auth_system_user');
  await platformAdminDb.connect();
  await platformAdminDb.verifyRole('platform_admin_user');
  await ingestDb.connect();
  await ingestDb.verifyRole('webhook_ingest_user');

  const metaWebhookQueue = env.REDIS_URL
    ? createBullMqWebhookDispatcher(env.REDIS_URL, logger)
    : undefined;
  const outboundMessageQueue = env.REDIS_URL
    ? createBullMqOutboundDispatcher(env.REDIS_URL, logger)
    : undefined;
  const campaignDispatchQueue = env.REDIS_URL
    ? createBullMqCampaignDispatchDispatcher(env.REDIS_URL, logger)
    : undefined;

  let realtimeGateway: RealtimeGateway | null = null;
  const realtimePublisher: RealtimeEventPublisher = {
    publishOutboxEvents: (tenantId, events) =>
      realtimeGateway?.publisher.publishOutboxEvents(tenantId, events) ?? Promise.resolve(),
  };

  const mailAdapter = createMailAdapter(env, logger);
  if (env.MAIL_PROVIDER === 'smtp') {
    await mailAdapter.verifyConnection?.();
  }

  const app = createApp({
    env,
    logger,
    prisma: db.client,
    db,
    authAuditDb,
    platformAdminDb,
    ingestDb,
    mailAdapter,
    metaWebhookDispatcher: metaWebhookQueue?.dispatcher,
    outboundMessageDispatcher: outboundMessageQueue?.dispatcher,
    campaignDispatchDispatcher: campaignDispatchQueue?.dispatcher,
    realtimePublisher,
    readinessChecker: {
      checkPostgres: () => db.checkHealth(),
      checkRedis: (url) => checkRedisReadiness(url),
    },
  });

  const server = app.listen(env.API_PORT, () => {
    logger.info(
      { port: env.API_PORT, environment: env.NODE_ENV },
      'WhatsApp SaaS API server started',
    );
  });

  realtimeGateway = await createRealtimeGateway({
    httpServer: server,
    env,
    prisma: db.client,
    db,
    logger,
  });

  let recoveryInFlight = false;
  const recoveryService = metaWebhookQueue
    ? new MetaWebhookIngestionService(ingestDb, metaWebhookQueue.dispatcher, logger)
    : null;
  const messagesRecoveryRepo = outboundMessageQueue ? new MessagesRepository(db) : null;
  const campaignsRecoveryRepo = campaignDispatchQueue ? new CampaignsRepository(db) : null;
  const recoveryTimer =
    (recoveryService || messagesRecoveryRepo || campaignsRecoveryRepo) && env.NODE_ENV !== 'test'
      ? setInterval(() => {
          if (recoveryInFlight) return;
          recoveryInFlight = true;
          (async () => {
            if (recoveryService) {
              const res = await recoveryService.recoverPendingDispatches(50);
              if (
                res.recovered > 0 ||
                res.staleReclaimed > 0 ||
                res.staleDeadLettered > 0 ||
                res.failed > 0
              ) {
                logger.info(res, 'Automatic webhook dispatch recovery cycle completed');
              }
            }
            await runTenantRecoverySweep({
              platformAdminDb,
              logger,
              outbound:
                messagesRecoveryRepo && outboundMessageQueue
                  ? {
                      repo: messagesRecoveryRepo,
                      dispatcher: outboundMessageQueue.dispatcher,
                    }
                  : null,
              campaigns:
                campaignsRecoveryRepo && campaignDispatchQueue
                  ? {
                      repo: campaignsRecoveryRepo,
                      dispatcher: campaignDispatchQueue.dispatcher,
                    }
                  : null,
              realtime: realtimeGateway,
            });
          })()
            .catch((err) => {
              logger.warn(
                { errName: err instanceof Error ? err.name : 'UnknownError' },
                'Automatic recovery cycle failed',
              );
            })
            .finally(() => {
              recoveryInFlight = false;
            });
        }, 60_000)
      : null;
  recoveryTimer?.unref();

  let isShuttingDown = false;

  const shutdown = (signal: string): void => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    if (recoveryTimer) {
      clearInterval(recoveryTimer);
    }
    logger.info({ signal }, 'Graceful shutdown initiated');

    server.close((err) => {
      if (err) {
        logger.error({ err }, 'Error during HTTP server shutdown');
        process.exit(1);
      }

      Promise.all([
        realtimeGateway?.close() ?? Promise.resolve(),
        db.disconnect(),
        authAuditDb.disconnect(),
        platformAdminDb.disconnect(),
        ingestDb.disconnect(),
        metaWebhookQueue?.close() ?? Promise.resolve(),
        outboundMessageQueue?.close() ?? Promise.resolve(),
        campaignDispatchQueue?.close() ?? Promise.resolve(),
      ])
        .then(() => {
          logger.info('HTTP server and databases closed cleanly');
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
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

bootstrap().catch((err) => {
  console.error('API bootstrap failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
