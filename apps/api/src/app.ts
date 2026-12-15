import express, { type Express } from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import helmet from 'helmet';
import type { DatabaseService, PrismaClient } from '@whatsapp-saas/database';
import { APP_CONSTANTS } from '@whatsapp-saas/shared-config';
import type { MediaStorageService } from '@whatsapp-saas/shared-utils';
import { resolveTrustProxySetting, type ApiEnv } from './config/env.js';
import type { AppLogger } from './common/logger/logger.js';
import { createMailAdapter, type MailAdapter } from './infrastructure/mail/mail.adapter.js';
import { requestIdMiddleware } from './common/middleware/request-id.middleware.js';
import { createApiRateLimiter } from './common/middleware/rate-limit.middleware.js';
import { notFoundMiddleware } from './common/middleware/not-found.middleware.js';
import { createErrorHandlerMiddleware } from './common/middleware/error-handler.middleware.js';
import type { MetaGraphClient } from './modules/meta/meta.client.js';
import type { MetaWebhookQueueDispatcher } from './modules/meta/meta.webhook-ingestor.js';
import type { OutboundMessageDispatcher } from './modules/messages/messages.dispatcher.js';
import type { CampaignDispatchDispatcher } from './modules/campaigns/campaigns.dispatcher.js';
import type { RealtimeEventPublisher } from './realtime/realtime.events.js';
import { createV1Router, type ReadinessChecker } from './routes/v1.routes.js';

export interface CreateAppOptions {
  env: ApiEnv;
  logger: AppLogger;
  readinessChecker?: ReadinessChecker;
  prisma?: PrismaClient;
  db?: DatabaseService;
  authAuditDb?: DatabaseService;
  platformAdminDb?: DatabaseService;
  ingestDb?: DatabaseService;
  mailAdapter?: MailAdapter;
  metaClient?: MetaGraphClient;
  metaWebhookDispatcher?: MetaWebhookQueueDispatcher;
  outboundMessageDispatcher?: OutboundMessageDispatcher;
  campaignDispatchDispatcher?: CampaignDispatchDispatcher;
  realtimePublisher?: RealtimeEventPublisher;
  mediaStorage?: MediaStorageService;
}

export function createApp({
  env,
  logger,
  readinessChecker,
  prisma,
  db,
  authAuditDb,
  platformAdminDb,
  ingestDb,
  mailAdapter,
  metaClient,
  metaWebhookDispatcher,
  outboundMessageDispatcher,
  campaignDispatchDispatcher,
  realtimePublisher,
  mediaStorage,
}: CreateAppOptions): Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', resolveTrustProxySetting(env.NODE_ENV, env.TRUST_PROXY));
  app.use(requestIdMiddleware);
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      logger.info(
        {
          requestId: res.locals.requestId,
          method: req.method,
          path: req.originalUrl,
          statusCode: res.statusCode,
          durationMs: Date.now() - start,
        },
        'HTTP request completed',
      );
    });
    next();
  });

  app.use(helmet());
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || env.corsOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new Error('Origin not allowed by CORS policy'));
      },
      credentials: true,
    }),
  );

  app.use(cookieParser());
  app.use(
    express.json({
      limit: env.BODY_LIMIT,
      verify: (req, _res, buf) => {
        (req as express.Request).rawBody = buf;
      },
    }),
  );
  app.use(express.urlencoded({ extended: true, limit: env.BODY_LIMIT }));
  app.use(createApiRateLimiter(env.RATE_LIMIT_WINDOW_MS, env.RATE_LIMIT_MAX_REQUESTS));

  const effectiveMailAdapter = mailAdapter ?? createMailAdapter(env, logger);
  app.use(
    APP_CONSTANTS.API_PREFIX,
    createV1Router(
      env,
      readinessChecker,
      prisma,
      effectiveMailAdapter,
      logger,
      db,
      authAuditDb,
      platformAdminDb,
      metaClient,
      ingestDb,
      metaWebhookDispatcher,
      outboundMessageDispatcher,
      realtimePublisher,
      campaignDispatchDispatcher,
      mediaStorage,
    ),
  );

  app.use(notFoundMiddleware);
  app.use(createErrorHandlerMiddleware(logger, env.NODE_ENV));

  return app;
}
