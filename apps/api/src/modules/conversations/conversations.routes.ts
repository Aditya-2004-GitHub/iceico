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
import {
  validateBody,
  validateParams,
  validateQuery,
} from '../../common/middleware/validate.middleware.js';
import type { RealtimeEventPublisher } from '../../realtime/realtime.events.js';
import { ConversationsRepository } from './conversations.repository.js';
import { ConversationsService } from './conversations.service.js';
import { ConversationsController } from './conversations.controller.js';
import {
  assignConversationSchema,
  conversationIdParamSchema,
  listConversationMessagesQuerySchema,
  listConversationsQuerySchema,
  updateConversationStatusSchema,
} from './conversations.schema.js';

export function createConversationsRouter(
  prisma: PrismaClient,
  env: ApiEnv,
  db: DatabaseService,
  logger?: AppLogger,
  realtimePublisher?: RealtimeEventPublisher,
): Router {
  const router = Router();
  const requireAuth = createRequireAuthMiddleware(prisma, env);
  const requireTenant = createRequireTenantMiddleware(db);

  const repository = new ConversationsRepository(db);
  const service = new ConversationsService(repository, logger, realtimePublisher);
  const controller = new ConversationsController(service);

  router.get(
    '/',
    requireAuth,
    requireTenant,
    requireAnyPermission('inbox:read_assigned', 'inbox:read_all'),
    validateQuery(listConversationsQuerySchema),
    controller.listConversations,
  );

  router.get(
    '/members',
    requireAuth,
    requireTenant,
    requireAnyPermission('inbox:assign', 'inbox:read_all', 'team:read'),
    controller.listAssignableMembers,
  );

  router.get(
    '/:conversationId',
    requireAuth,
    requireTenant,
    requireAnyPermission('inbox:read_assigned', 'inbox:read_all'),
    validateParams(conversationIdParamSchema),
    controller.getConversation,
  );

  router.get(
    '/:conversationId/messages',
    requireAuth,
    requireTenant,
    requireAnyPermission('inbox:read_assigned', 'inbox:read_all'),
    validateParams(conversationIdParamSchema),
    validateQuery(listConversationMessagesQuerySchema),
    controller.listConversationMessages,
  );

  router.patch(
    '/:conversationId/assignment',
    requireAuth,
    requireTenant,
    requirePermission('inbox:assign'),
    requireCsrf,
    validateParams(conversationIdParamSchema),
    validateBody(assignConversationSchema),
    controller.assignConversation,
  );

  router.patch(
    '/:conversationId/status',
    requireAuth,
    requireTenant,
    requirePermission('inbox:manage_status'),
    requireCsrf,
    validateParams(conversationIdParamSchema),
    validateBody(updateConversationStatusSchema),
    controller.updateStatus,
  );

  router.post(
    '/:conversationId/read',
    requireAuth,
    requireTenant,
    requireAnyPermission('inbox:read_assigned', 'inbox:read_all'),
    requireCsrf,
    validateParams(conversationIdParamSchema),
    controller.markRead,
  );

  return router;
}
