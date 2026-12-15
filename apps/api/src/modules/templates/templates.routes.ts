import { Router } from 'express';
import type { DatabaseService, PrismaClient } from '@whatsapp-saas/database';
import type { ApiEnv } from '../../config/env.js';
import type { AppLogger } from '../../common/logger/logger.js';
import { createRequireAuthMiddleware } from '../../common/middleware/auth.middleware.js';
import { createRequireTenantMiddleware } from '../../common/middleware/tenant.middleware.js';
import {
  requireAnyPermission,
  requirePermission,
} from '../../common/middleware/rbac.middleware.js';
import { requireCsrf } from '../../common/middleware/csrf.middleware.js';
import { createApiRateLimiter } from '../../common/middleware/rate-limit.middleware.js';
import { validateBody, validateQuery } from '../../common/middleware/validate.middleware.js';
import { MetaGraphClient } from '../meta/meta.client.js';
import { TemplatesRepository } from './templates.repository.js';
import { TemplatesService } from './templates.service.js';
import { TemplatesController } from './templates.controller.js';
import { listTemplatesQuerySchema, syncTemplatesSchema } from './templates.schema.js';

export function createTemplatesRouter(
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
  const repository = new TemplatesRepository(db);
  const service = new TemplatesService(repository, client, env, logger);
  const controller = new TemplatesController(repository, service);

  const requireAuth = createRequireAuthMiddleware(prisma, env);
  const requireTenant = createRequireTenantMiddleware(db);
  const syncLimiter = createApiRateLimiter(60_000, 10);

  router.use(requireAuth, requireTenant);

  router.get(
    '/',
    requirePermission('templates:read'),
    validateQuery(listTemplatesQuerySchema),
    controller.listTemplates,
  );
  router.post(
    '/sync',
    requireAnyPermission('tenants:manage', 'templates:manage'),
    requireCsrf,
    syncLimiter,
    validateBody(syncTemplatesSchema),
    controller.syncTemplates,
  );

  return router;
}
