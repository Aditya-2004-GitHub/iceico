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
import {
  validateBody,
  validateParams,
  validateQuery,
} from '../../common/middleware/validate.middleware.js';
import { ContactsRepository } from './contacts.repository.js';
import { ContactsController } from './contacts.controller.js';
import {
  bulkRecordConsentSchema,
  contactIdParamSchema,
  createContactSchema,
  importContactsCsvSchema,
  listContactsQuerySchema,
  recordConsentSchema,
  updateContactSchema,
} from './contacts.schema.js';

export function createContactsRouter(
  prisma: PrismaClient,
  env: ApiEnv,
  db: DatabaseService,
  logger?: AppLogger,
): Router {
  const router = Router();
  const repository = new ContactsRepository(db);
  const controller = new ContactsController(repository, logger);

  const requireAuth = createRequireAuthMiddleware(prisma, env);
  const requireTenant = createRequireTenantMiddleware(db);
  const bulkLimiter = createApiRateLimiter(60_000, 15);

  router.use(requireAuth, requireTenant);

  router.get(
    '/',
    requirePermission('contacts:browse'),
    validateQuery(listContactsQuerySchema),
    controller.listContacts,
  );
  router.get(
    '/export',
    requirePermission('contacts:write'),
    bulkLimiter,
    validateQuery(listContactsQuerySchema),
    controller.exportCsv,
  );
  router.post(
    '/import',
    requirePermission('contacts:write'),
    requireCsrf,
    bulkLimiter,
    validateBody(importContactsCsvSchema),
    controller.importCsv,
  );
  router.post(
    '/bulk-consent',
    requirePermission('contacts:write'),
    requireCsrf,
    bulkLimiter,
    validateBody(bulkRecordConsentSchema),
    controller.bulkRecordConsent,
  );
  router.post(
    '/',
    requirePermission('contacts:write'),
    requireCsrf,
    validateBody(createContactSchema),
    controller.createContact,
  );
  router.get(
    '/:contactId',
    requireAnyPermission('contacts:browse', 'inbox:read_assigned'),
    validateParams(contactIdParamSchema),
    controller.getContactDetails,
  );
  router.patch(
    '/:contactId',
    requirePermission('contacts:write'),
    requireCsrf,
    validateParams(contactIdParamSchema),
    validateBody(updateContactSchema),
    controller.updateContact,
  );
  router.post(
    '/:contactId/archive',
    requirePermission('contacts:write'),
    requireCsrf,
    validateParams(contactIdParamSchema),
    controller.archiveContact,
  );
  router.post(
    '/:contactId/restore',
    requirePermission('contacts:write'),
    requireCsrf,
    validateParams(contactIdParamSchema),
    controller.restoreContact,
  );
  router.post(
    '/:contactId/consent',
    requirePermission('contacts:write'),
    requireCsrf,
    validateParams(contactIdParamSchema),
    validateBody(recordConsentSchema),
    controller.recordConsent,
  );
  router.get(
    '/:contactId/consent',
    requireAnyPermission('contacts:browse', 'inbox:read_assigned'),
    validateParams(contactIdParamSchema),
    controller.listConsentHistory,
  );
  router.get(
    '/:contactId/suppression',
    requireAnyPermission('contacts:browse', 'inbox:read_assigned'),
    validateParams(contactIdParamSchema),
    controller.checkSuppression,
  );

  return router;
}
