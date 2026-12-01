import { Router } from 'express';
import type { DatabaseService, PrismaClient } from '@whatsapp-saas/database';
import type { ApiEnv } from '../../config/env.js';
import { createRequireAuthMiddleware } from '../../common/middleware/auth.middleware.js';
import { requirePlatformAdmin } from '../../common/middleware/rbac.middleware.js';
import { requireCsrf } from '../../common/middleware/csrf.middleware.js';
import {
  validateBody,
  validateParams,
  validateQuery,
} from '../../common/middleware/validate.middleware.js';
import { PlatformAdminRepository } from './platform-admin.repository.js';
import { PlatformAdminService } from './platform-admin.service.js';
import { PlatformAdminController } from './platform-admin.controller.js';
import {
  listMembershipsQuerySchema,
  listTenantsQuerySchema,
  membershipIdParamSchema,
  removeMembershipSchema,
  tenantIdParamSchema,
  updateMembershipStatusSchema,
  updateTenantStatusSchema,
} from './platform-admin.schema.js';

export function createPlatformAdminRouter(
  authPrisma: PrismaClient,
  env: ApiEnv,
  platformAdminDb: DatabaseService,
): Router {
  const router = Router();
  const repository = new PlatformAdminRepository(platformAdminDb);
  const service = new PlatformAdminService(repository);
  const controller = new PlatformAdminController(service);
  const requireAuth = createRequireAuthMiddleware(authPrisma, env);

  router.use(requireAuth, requirePlatformAdmin);

  router.get('/overview', controller.getOverview);
  router.get('/tenants', validateQuery(listTenantsQuerySchema), controller.listTenants);
  router.get(
    '/tenants/:tenantId',
    validateParams(tenantIdParamSchema),
    controller.getTenantDetails,
  );
  router.patch(
    '/tenants/:tenantId/status',
    requireCsrf,
    validateParams(tenantIdParamSchema),
    validateBody(updateTenantStatusSchema),
    controller.updateTenantStatus,
  );
  router.get(
    '/tenants/:tenantId/memberships',
    validateParams(tenantIdParamSchema),
    validateQuery(listMembershipsQuerySchema),
    controller.listTenantMemberships,
  );
  router.patch(
    '/tenants/:tenantId/memberships/:membershipId/status',
    requireCsrf,
    validateParams(membershipIdParamSchema),
    validateBody(updateMembershipStatusSchema),
    controller.updateMembershipStatus,
  );
  router.delete(
    '/tenants/:tenantId/memberships/:membershipId',
    requireCsrf,
    validateParams(membershipIdParamSchema),
    validateBody(removeMembershipSchema),
    controller.removeMembership,
  );

  return router;
}
