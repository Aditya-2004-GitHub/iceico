import { Router, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import type { DatabaseService, PrismaClient } from '@whatsapp-saas/database';
import type { MediaStorageService } from '@whatsapp-saas/shared-utils';
import type { ApiEnv } from '../../config/env.js';
import type { AppLogger } from '../../common/logger/logger.js';
import { createRequireAuthMiddleware } from '../../common/middleware/auth.middleware.js';
import { createRequireTenantMiddleware } from '../../common/middleware/tenant.middleware.js';
import {
  requireAnyPermission,
  requirePermission,
} from '../../common/middleware/rbac.middleware.js';
import { requireCsrf } from '../../common/middleware/csrf.middleware.js';
import { validateParams } from '../../common/middleware/validate.middleware.js';
import { buildErrorResponse } from '../../common/utils/api-response.js';
import { createApiMediaStorageService } from './storage/media-storage.service.js';
import { mediaIdParamSchema } from './media.schema.js';
import { createUploadSingleMediaMiddleware } from './media.upload.middleware.js';
import { MediaRepository } from './media.repository.js';
import { MediaService } from './media.service.js';
import { MediaController } from './media.controller.js';

export function createMediaRouter(
  prisma: PrismaClient,
  env: ApiEnv,
  db: DatabaseService,
  logger?: AppLogger,
  mediaStorage?: MediaStorageService,
): Router {
  const router = Router();
  let cachedStorage: MediaStorageService | null = mediaStorage ?? null;
  const getStorage = (): MediaStorageService => {
    if (!cachedStorage) {
      cachedStorage = createApiMediaStorageService(env);
    }
    return cachedStorage;
  };
  const lazyStorage: MediaStorageService = {
    putObject: (input) => getStorage().putObject(input),
    getObjectStream: (key, range) => getStorage().getObjectStream(key, range),
    deleteObject: (key) => getStorage().deleteObject(key),
    headObject: (key) => getStorage().headObject(key),
  };
  const repository = new MediaRepository(db);
  const service = new MediaService(repository, lazyStorage, env, logger);
  const controller = new MediaController(service);

  const requireAuth = createRequireAuthMiddleware(prisma, env);
  const requireTenant = createRequireTenantMiddleware(db);
  const uploadSingleMedia = createUploadSingleMediaMiddleware(env);

  const tenantUploadLimiter = rateLimit({
    windowMs: 60_000,
    max: Math.max(10, Math.min(env.MESSAGE_RATE_LIMIT_MAX_PER_MIN, 1000)),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: Request) => req.tenant?.tenantId ?? 'anonymous',
    handler: (_req: Request, res: Response) => {
      const requestId = typeof res.locals.requestId === 'string' ? res.locals.requestId : 'unknown';
      res
        .status(429)
        .json(
          buildErrorResponse(
            'TENANT_MEDIA_RATE_LIMITED',
            'Tenant media upload rate limit exceeded; retry shortly',
            requestId,
          ),
        );
    },
  });

  router.post(
    '/upload',
    requireAuth,
    requireTenant,
    requirePermission('messages:send'),
    requireCsrf,
    tenantUploadLimiter,
    uploadSingleMedia,
    controller.upload,
  );

  router.get(
    '/:mediaId',
    requireAuth,
    requireTenant,
    requireAnyPermission('inbox:read_assigned', 'inbox:read_all', 'contacts:browse'),
    validateParams(mediaIdParamSchema),
    controller.getMetadata,
  );

  router.get(
    '/:mediaId/content',
    requireAuth,
    requireTenant,
    requireAnyPermission('inbox:read_assigned', 'inbox:read_all', 'contacts:browse'),
    validateParams(mediaIdParamSchema),
    controller.getContent,
  );

  router.delete(
    '/:mediaId',
    requireAuth,
    requireTenant,
    requirePermission('messages:send'),
    requireCsrf,
    validateParams(mediaIdParamSchema),
    controller.remove,
  );

  return router;
}
