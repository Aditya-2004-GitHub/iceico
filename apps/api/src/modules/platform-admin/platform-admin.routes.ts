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
import {
  MetaWebhookIngestionService,
  type MetaWebhookQueueDispatcher,
} from '../meta/meta.webhook-ingestor.js';
import { buildSuccessResponse } from '../../common/utils/api-response.js';
import type { MailAdapter } from '../../infrastructure/mail/mail.adapter.js';
import { AppError } from '../../common/errors/app-error.js';
import { PlatformAdminRepository } from './platform-admin.repository.js';
import { PlatformAdminService } from './platform-admin.service.js';
import { PlatformAdminController } from './platform-admin.controller.js';
import {
  addTenantOwnerSchema,
  createTenantSchema,
  deleteTenantSchema,
  listMembershipsQuerySchema,
  listTenantsQuerySchema,
  membershipIdParamSchema,
  removeMembershipSchema,
  tenantIdParamSchema,
  transferOwnershipSchema,
  updateMembershipStatusSchema,
  updateTenantStatusSchema,
} from './platform-admin.schema.js';

export function createPlatformAdminRouter(
  authPrisma: PrismaClient,
  env: ApiEnv,
  platformAdminDb: DatabaseService,
  metaWebhookDispatcher?: MetaWebhookQueueDispatcher,
  ingestDb?: DatabaseService,
  appDb?: DatabaseService,
  mailAdapter?: MailAdapter,
): Router {
  const router = Router();
  const repository = new PlatformAdminRepository(platformAdminDb, appDb);
  const service = new PlatformAdminService(repository, mailAdapter);
  const controller = new PlatformAdminController(service);
  const requireAuth = createRequireAuthMiddleware(authPrisma, env);

  router.use(requireAuth, requirePlatformAdmin);

  router.get('/overview', controller.getOverview);
  router.get('/tenants', validateQuery(listTenantsQuerySchema), controller.listTenants);
  router.post('/tenants', requireCsrf, validateBody(createTenantSchema), controller.createTenant);
  router.delete(
    '/tenants/:tenantId',
    requireCsrf,
    validateParams(tenantIdParamSchema),
    validateBody(deleteTenantSchema),
    controller.deleteTenant,
  );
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
  router.post(
    '/tenants/:tenantId/owners',
    requireCsrf,
    validateParams(tenantIdParamSchema),
    validateBody(addTenantOwnerSchema),
    controller.addTenantOwner,
  );
  router.post(
    '/tenants/:tenantId/owners/transfer',
    requireCsrf,
    validateParams(tenantIdParamSchema),
    validateBody(transferOwnershipSchema),
    controller.transferOwnership,
  );
  router.delete(
    '/tenants/:tenantId/owners/:membershipId',
    requireCsrf,
    validateParams(membershipIdParamSchema),
    validateBody(removeMembershipSchema),
    controller.removeTenantOwner,
  );
  router.post('/webhooks/recover', requireCsrf, async (req, res) => {
    if (!ingestDb || !metaWebhookDispatcher) {
      throw new AppError(
        503,
        'WEBHOOK_RECOVERY_UNAVAILABLE',
        'Webhook ingestion DB or BullMQ dispatcher is not configured',
      );
    }
    const recoveryService = new MetaWebhookIngestionService(ingestDb, metaWebhookDispatcher);
    const result = await recoveryService.recoverPendingDispatches(50);

    await platformAdminDb.client.auditLog.create({
      data: {
        tenantId: null,
        actorUserId: req.auth!.userId,
        action: 'platform_admin.webhooks.recovered',
        resourceType: 'webhook_event',
        ip: req.ip ?? null,
        metadataJson: result,
      },
    });

    res.status(200).json(buildSuccessResponse(result, String(res.locals.requestId ?? 'unknown')));
  });

  return router;
}
