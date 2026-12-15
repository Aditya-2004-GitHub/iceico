import { Router, type Request, type Response } from 'express';
import type { DatabaseService, PrismaClient } from '@whatsapp-saas/database';
import type {
  ApiRootPayload,
  DependencyCheckResult,
  HealthPayload,
  ReadinessPayload,
} from '@whatsapp-saas/shared-types';
import type { ApiEnv } from '../config/env.js';
import type { AppLogger } from '../common/logger/logger.js';
import type { MailAdapter } from '../infrastructure/mail/mail.adapter.js';
import { buildSuccessResponse } from '../common/utils/api-response.js';
import { checkPostgresReadiness } from '../infrastructure/postgres.js';
import { checkRedisReadiness } from '../infrastructure/redis.js';
import { createAuthRouter } from '../modules/auth/auth.routes.js';
import { createTenantsRouter } from '../modules/tenants/tenants.routes.js';
import { createPlatformAdminRouter } from '../modules/platform-admin/platform-admin.routes.js';
import type { MetaGraphClient } from '../modules/meta/meta.client.js';
import type { MetaWebhookQueueDispatcher } from '../modules/meta/meta.webhook-ingestor.js';
import { createMetaRouter, createMetaWebhookRouter } from '../modules/meta/meta.routes.js';
import { createContactsRouter } from '../modules/contacts/contacts.routes.js';
import { createGroupsRouter } from '../modules/groups/groups.routes.js';
import { createTemplatesRouter } from '../modules/templates/templates.routes.js';
import type { OutboundMessageDispatcher } from '../modules/messages/messages.dispatcher.js';
import { createMessagesRouter } from '../modules/messages/messages.routes.js';
import { createConversationsRouter } from '../modules/conversations/conversations.routes.js';
import type { CampaignDispatchDispatcher } from '../modules/campaigns/campaigns.dispatcher.js';
import { createCampaignsRouter } from '../modules/campaigns/campaigns.routes.js';
import type { MediaStorageService } from '@whatsapp-saas/shared-utils';
import { createMediaRouter } from '../modules/media/media.routes.js';
import { createTeamRouter } from '../modules/team/team.routes.js';
import type { RealtimeEventPublisher } from '../realtime/realtime.events.js';

export interface ReadinessChecker {
  checkPostgres: (url: string | undefined) => Promise<DependencyCheckResult>;
  checkRedis: (url: string | undefined) => Promise<DependencyCheckResult>;
}

const defaultReadinessChecker: ReadinessChecker = {
  checkPostgres: checkPostgresReadiness,
  checkRedis: checkRedisReadiness,
};

export interface V1RouterOptions {
  env: ApiEnv;
  checker?: ReadinessChecker;
  prisma?: PrismaClient;
  mailAdapter?: MailAdapter;
}

export function createV1Router(
  env: ApiEnv,
  checker: ReadinessChecker = defaultReadinessChecker,
  prisma?: PrismaClient,
  mailAdapter?: MailAdapter,
  logger?: AppLogger,
  db?: DatabaseService,
  authAuditDb?: DatabaseService,
  platformAdminDb?: DatabaseService,
  metaClient?: MetaGraphClient,
  ingestDb?: DatabaseService,
  metaWebhookDispatcher?: MetaWebhookQueueDispatcher,
  outboundMessageDispatcher?: OutboundMessageDispatcher,
  realtimePublisher?: RealtimeEventPublisher,
  campaignDispatchDispatcher?: CampaignDispatchDispatcher,
  mediaStorage?: MediaStorageService,
): Router {
  const router = Router();

  router.get('/', (_req: Request, res: Response) => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const payload: ApiRootPayload = {
      name: 'WhatsApp SaaS Platform API',
      version: '1.0.0',
      status: 'running',
      documentation: '/docs/API_SPECIFICATION.yaml',
    };
    res.status(200).json(buildSuccessResponse(payload, requestId));
  });

  router.get('/health', (_req: Request, res: Response) => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const payload: HealthPayload = {
      status: 'ok',
      service: 'whatsapp-saas-api',
      environment: env.NODE_ENV,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
    res.status(200).json(buildSuccessResponse(payload, requestId));
  });

  router.get('/ready', async (_req: Request, res: Response) => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const [postgres, redis] = await Promise.all([
      checker.checkPostgres(env.APP_DATABASE_URL),
      checker.checkRedis(env.REDIS_URL),
    ]);

    const isReady = postgres.status === 'up' && redis.status === 'up';
    const payload: ReadinessPayload = {
      status: isReady ? 'ready' : 'not_ready',
      service: 'whatsapp-saas-api',
      timestamp: new Date().toISOString(),
      dependencies: { postgres, redis },
    };

    res.status(isReady ? 200 : 503).json(buildSuccessResponse(payload, requestId));
  });

  if (prisma && mailAdapter) {
    router.use('/auth', createAuthRouter(prisma, mailAdapter, env, logger, db, authAuditDb));
    router.use('/tenants', createTenantsRouter(prisma, env, db));
  }
  if (prisma && platformAdminDb) {
    router.use(
      '/platform-admin',
      createPlatformAdminRouter(
        prisma,
        env,
        platformAdminDb,
        metaWebhookDispatcher,
        ingestDb,
        db,
        mailAdapter,
      ),
    );
  }
  if (prisma && db) {
    router.use('/meta', createMetaRouter(prisma, env, db, logger, metaClient));
    router.use('/contacts', createContactsRouter(prisma, env, db, logger));
    router.use('/groups', createGroupsRouter(prisma, env, db));
    router.use('/templates', createTemplatesRouter(prisma, env, db, logger, metaClient));
    router.use(
      '/conversations',
      createConversationsRouter(prisma, env, db, logger, realtimePublisher),
    );
    router.use(
      '/campaigns',
      createCampaignsRouter(prisma, env, db, campaignDispatchDispatcher, logger),
    );
    router.use('/media', createMediaRouter(prisma, env, db, logger, mediaStorage));
    if (mailAdapter) {
      router.use('/team', createTeamRouter(prisma, env, db, mailAdapter));
    }
    router.use(
      '/',
      createMessagesRouter(prisma, env, db, logger, outboundMessageDispatcher, realtimePublisher),
    );
  }
  router.use(
    '/webhooks/meta',
    createMetaWebhookRouter(env, logger, ingestDb, metaWebhookDispatcher),
  );

  return router;
}
