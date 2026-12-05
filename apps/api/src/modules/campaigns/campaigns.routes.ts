import { Router } from 'express';
import type { DatabaseService, PrismaClient } from '@whatsapp-saas/database';
import type { ApiEnv } from '../../config/env.js';
import { createRequireAuthMiddleware } from '../../common/middleware/auth.middleware.js';
import { createRequireTenantMiddleware } from '../../common/middleware/tenant.middleware.js';
import { requirePermission } from '../../common/middleware/rbac.middleware.js';
import { requireCsrf } from '../../common/middleware/csrf.middleware.js';
import {
  validateBody,
  validateParams,
  validateQuery,
} from '../../common/middleware/validate.middleware.js';
import type { AppLogger } from '../../common/logger/logger.js';
import type { CampaignDispatchDispatcher } from './campaigns.dispatcher.js';
import { CampaignsRepository } from './campaigns.repository.js';
import { CampaignsService } from './campaigns.service.js';
import { CampaignsController } from './campaigns.controller.js';
import {
  audienceSelectionSchema,
  campaignIdParamSchema,
  createCampaignSchema,
  dispatchCampaignSchema,
  listCampaignExclusionsQuerySchema,
  listCampaignRecipientsQuerySchema,
  listCampaignsQuerySchema,
  updateCampaignSchema,
} from './campaigns.schema.js';

export function createCampaignsRouter(
  prisma: PrismaClient,
  env: ApiEnv,
  db: DatabaseService,
  campaignDispatchDispatcher?: CampaignDispatchDispatcher,
  logger?: AppLogger,
): Router {
  const router = Router();
  const requireAuth = createRequireAuthMiddleware(prisma, env);
  const requireTenant = createRequireTenantMiddleware(db);

  const repository = new CampaignsRepository(db);
  const service = new CampaignsService(repository, campaignDispatchDispatcher, logger);
  const controller = new CampaignsController(service);

  router.use(requireAuth, requireTenant);

  router.post(
    '/',
    requirePermission('campaigns:write'),
    requireCsrf,
    validateBody(createCampaignSchema),
    controller.createCampaign,
  );

  router.get(
    '/',
    requirePermission('campaigns:read'),
    validateQuery(listCampaignsQuerySchema),
    controller.listCampaigns,
  );

  router.get(
    '/:campaignId',
    requirePermission('campaigns:read'),
    validateParams(campaignIdParamSchema),
    controller.getCampaign,
  );

  router.patch(
    '/:campaignId',
    requirePermission('campaigns:write'),
    requireCsrf,
    validateParams(campaignIdParamSchema),
    validateBody(updateCampaignSchema),
    controller.updateCampaign,
  );

  router.delete(
    '/:campaignId',
    requirePermission('campaigns:write'),
    requireCsrf,
    validateParams(campaignIdParamSchema),
    controller.deleteCampaign,
  );

  router.get(
    '/:campaignId/recipients',
    requirePermission('campaigns:read'),
    validateParams(campaignIdParamSchema),
    validateQuery(listCampaignRecipientsQuerySchema),
    controller.listRecipients,
  );

  router.get(
    '/:campaignId/stats',
    requirePermission('campaigns:read'),
    validateParams(campaignIdParamSchema),
    controller.getStats,
  );

  router.post(
    '/:campaignId/audience/preview',
    requirePermission('campaigns:read'),
    requireCsrf,
    validateParams(campaignIdParamSchema),
    validateBody(audienceSelectionSchema),
    controller.previewAudience,
  );

  router.post(
    '/:campaignId/audience/materialize',
    requirePermission('campaigns:write'),
    requireCsrf,
    validateParams(campaignIdParamSchema),
    validateBody(audienceSelectionSchema),
    controller.materializeAudience,
  );

  router.get(
    '/:campaignId/audience',
    requirePermission('campaigns:read'),
    validateParams(campaignIdParamSchema),
    controller.getAudienceStatus,
  );

  router.get(
    '/:campaignId/exclusions',
    requirePermission('campaigns:read'),
    validateParams(campaignIdParamSchema),
    validateQuery(listCampaignExclusionsQuerySchema),
    controller.listExclusions,
  );

  router.post(
    '/:campaignId/dispatch',
    requirePermission('campaigns:write'),
    requireCsrf,
    validateParams(campaignIdParamSchema),
    validateBody(dispatchCampaignSchema),
    controller.dispatchCampaign,
  );

  return router;
}
