import { Router } from 'express';
import type { DatabaseService, PrismaClient } from '@whatsapp-saas/database';
import type { ApiEnv } from '../../config/env.js';
import type { AppLogger } from '../../common/logger/logger.js';
import { createRequireAuthMiddleware } from '../../common/middleware/auth.middleware.js';
import { createRequireTenantMiddleware } from '../../common/middleware/tenant.middleware.js';
import {
  requireAnyPermission,
  requirePlatformAdmin,
} from '../../common/middleware/rbac.middleware.js';
import { requireCsrf } from '../../common/middleware/csrf.middleware.js';
import {
  validateBody,
  validateParams,
  validateQuery,
} from '../../common/middleware/validate.middleware.js';
import { MetaGraphClient } from './meta.client.js';
import { MetaRepository } from './meta.repository.js';
import { MetaService } from './meta.service.js';
import { MetaController } from './meta.controller.js';
import {
  MetaWebhookIngestionService,
  type MetaWebhookQueueDispatcher,
} from './meta.webhook-ingestor.js';
import {
  embeddedSignupCallbackSchema,
  metaDiagnosticsRequestSchema,
  metaWebhookVerifyQuerySchema,
  wabaIdParamSchema,
} from './meta.schema.js';

export function createMetaRouter(
  prisma: PrismaClient,
  env: ApiEnv,
  db: DatabaseService,
  logger?: AppLogger,
  metaClient?: MetaGraphClient,
): Router {
  const router = Router();
  const client =
    metaClient ??
    new MetaGraphClient({
      graphApiVersion: env.META_GRAPH_API_VERSION,
      appId: env.META_APP_ID,
      appSecret: env.META_APP_SECRET,
    });
  const repository = new MetaRepository(db);
  const service = new MetaService(repository, client, env, logger);
  const controller = new MetaController(service, env, logger);

  const requireAuth = createRequireAuthMiddleware(prisma, env);
  const requireTenant = createRequireTenantMiddleware(db);

  // Tenant-scoped Embedded Signup & asset routes
  router.get(
    '/embedded-signup/config',
    requireAuth,
    requireTenant,
    requireAnyPermission('tenants:manage', 'whatsapp:manage'),
    controller.getEmbeddedSignupConfig,
  );
  router.post(
    '/embedded-signup/session',
    requireAuth,
    requireTenant,
    requireAnyPermission('tenants:manage', 'whatsapp:manage'),
    requireCsrf,
    controller.createEmbeddedSignupSession,
  );
  router.post(
    '/embedded-signup/callback',
    requireAuth,
    requireTenant,
    requireAnyPermission('tenants:manage', 'whatsapp:manage'),
    requireCsrf,
    validateBody(embeddedSignupCallbackSchema),
    controller.handleEmbeddedSignupCallback,
  );
  router.get(
    '/assets',
    requireAuth,
    requireTenant,
    requireAnyPermission('tenants:manage', 'whatsapp:manage'),
    controller.listConnectedAssets,
  );
  router.delete(
    '/assets/:wabaId',
    requireAuth,
    requireTenant,
    requireAnyPermission('tenants:manage', 'whatsapp:manage'),
    requireCsrf,
    validateParams(wabaIdParamSchema),
    controller.disconnectWaba,
  );

  // Platform-admin-only Cloud API diagnostic endpoint
  router.post(
    '/admin/diagnostics',
    requireAuth,
    requirePlatformAdmin,
    requireCsrf,
    validateBody(metaDiagnosticsRequestSchema),
    controller.runPlatformAdminDiagnostics,
  );

  return router;
}

export function createMetaWebhookRouter(
  env: ApiEnv,
  logger?: AppLogger,
  ingestDb?: DatabaseService,
  dispatcher?: MetaWebhookQueueDispatcher,
): Router {
  const router = Router();
  const dummyClient = new MetaGraphClient({ graphApiVersion: env.META_GRAPH_API_VERSION });
  const ingestionService = ingestDb
    ? new MetaWebhookIngestionService(ingestDb, dispatcher, logger)
    : undefined;
  const controller = new MetaController(
    new MetaService(null as unknown as MetaRepository, dummyClient, env, logger),
    env,
    logger,
    ingestionService,
  );

  router.get('/', validateQuery(metaWebhookVerifyQuerySchema), controller.verifyWebhook);
  router.post('/', controller.receiveWebhookEvent);

  return router;
}
