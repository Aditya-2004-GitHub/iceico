import { Router } from 'express';
import type { DatabaseService, PrismaClient } from '@whatsapp-saas/database';
import type { ApiEnv } from '../../config/env.js';
import { validateBody } from '../../common/middleware/validate.middleware.js';
import { requireCsrf } from '../../common/middleware/csrf.middleware.js';
import { createRequireAuthMiddleware } from '../../common/middleware/auth.middleware.js';
import { TenantsRepository } from './tenants.repository.js';
import { TenantsService } from './tenants.service.js';
import { TenantsController } from './tenants.controller.js';
import { switchTenantSchema } from './tenants.schema.js';

export function createTenantsRouter(
  prisma: PrismaClient,
  env: ApiEnv,
  db?: DatabaseService,
): Router {
  const router = Router();
  const repo = new TenantsRepository(prisma, db);
  const service = new TenantsService(repo, env);
  const controller = new TenantsController(service, env);
  const requireAuth = createRequireAuthMiddleware(prisma, env);

  router.get('/memberships', requireAuth, controller.memberships);
  router.post(
    '/switch',
    requireAuth,
    requireCsrf,
    validateBody(switchTenantSchema),
    controller.switchTenant,
  );

  return router;
}
