import { Router } from 'express';
import rateLimit from 'express-rate-limit';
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
import { buildErrorResponse } from '../../common/utils/api-response.js';
import type { RealtimeEventPublisher } from '../../realtime/realtime.events.js';
import type { OutboundMessageDispatcher } from './messages.dispatcher.js';
import { MessagesRepository } from './messages.repository.js';
import { MessagesService } from './messages.service.js';
import { MessagesController } from './messages.controller.js';
import {
  contactMessagesParamSchema,
  listMessagesQuerySchema,
  messageIdParamSchema,
  sendMediaMessageSchema,
  sendTemplateMessageSchema,
  sendTextMessageSchema,
} from './messages.schema.js';

export function createMessagesRouter(
  prisma: PrismaClient,
  env: ApiEnv,
  db: DatabaseService,
  logger?: AppLogger,
  outboundDispatcher?: OutboundMessageDispatcher,
  realtimePublisher?: RealtimeEventPublisher,
): Router {
  const router = Router();
  const repository = new MessagesRepository(db);
  const service = new MessagesService(repository, outboundDispatcher, logger, realtimePublisher);
  const controller = new MessagesController(repository, service);

  const requireAuth = createRequireAuthMiddleware(prisma, env);
  const requireTenant = createRequireTenantMiddleware(db);

  // Per-tenant outbound send rate limiter (keyed by authenticated tenantId)
  const tenantSendLimiter = rateLimit({
    windowMs: 60_000,
    max: env.MESSAGE_RATE_LIMIT_MAX_PER_MIN,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => req.tenant?.tenantId ?? 'anonymous',
    handler: (_req, res) => {
      const requestId = typeof res.locals.requestId === 'string' ? res.locals.requestId : 'unknown';
      res
        .status(429)
        .json(
          buildErrorResponse(
            'TENANT_MESSAGE_RATE_LIMITED',
            'Tenant outbound messaging rate limit exceeded; try again shortly',
            requestId,
          ),
        );
    },
  });

  router.post(
    '/messages/text',
    requireAuth,
    requireTenant,
    requirePermission('messages:send'),
    requireCsrf,
    tenantSendLimiter,
    validateBody(sendTextMessageSchema),
    controller.sendText,
  );
  router.post(
    '/messages/template',
    requireAuth,
    requireTenant,
    requirePermission('messages:send'),
    requireCsrf,
    tenantSendLimiter,
    validateBody(sendTemplateMessageSchema),
    controller.sendTemplate,
  );
  router.post(
    '/messages/media',
    requireAuth,
    requireTenant,
    requirePermission('messages:send'),
    requireCsrf,
    tenantSendLimiter,
    validateBody(sendMediaMessageSchema),
    controller.sendMedia,
  );
  router.get(
    '/messages',
    requireAuth,
    requireTenant,
    requireAnyPermission('inbox:read_assigned', 'inbox:read_all', 'contacts:browse'),
    validateQuery(listMessagesQuerySchema),
    controller.listMessages,
  );
  router.get(
    '/messages/:messageId',
    requireAuth,
    requireTenant,
    requireAnyPermission('inbox:read_assigned', 'inbox:read_all', 'contacts:browse'),
    validateParams(messageIdParamSchema),
    controller.getMessageDetails,
  );
  router.get(
    '/contacts/:contactId/messages',
    requireAuth,
    requireTenant,
    requireAnyPermission('inbox:read_assigned', 'inbox:read_all', 'contacts:browse'),
    validateParams(contactMessagesParamSchema),
    validateQuery(listMessagesQuerySchema),
    controller.listContactMessages,
  );

  return router;
}
