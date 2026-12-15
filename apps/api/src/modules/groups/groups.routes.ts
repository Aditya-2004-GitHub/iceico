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
import { GroupsRepository } from './groups.repository.js';
import { GroupsController } from './groups.controller.js';
import {
  addGroupMembersSchema,
  createGroupSchema,
  groupIdParamSchema,
  groupMemberParamSchema,
  listGroupMembersQuerySchema,
  listGroupsQuerySchema,
  updateGroupSchema,
} from './groups.schema.js';

export function createGroupsRouter(prisma: PrismaClient, env: ApiEnv, db: DatabaseService): Router {
  const router = Router();
  const repository = new GroupsRepository(db);
  const controller = new GroupsController(repository);

  const requireAuth = createRequireAuthMiddleware(prisma, env);
  const requireTenant = createRequireTenantMiddleware(db);

  router.use(requireAuth, requireTenant);

  router.get(
    '/',
    requirePermission('contacts:browse'),
    validateQuery(listGroupsQuerySchema),
    controller.listGroups,
  );
  router.post(
    '/',
    requirePermission('contacts:write'),
    requireCsrf,
    validateBody(createGroupSchema),
    controller.createGroup,
  );
  router.get(
    '/:groupId',
    requirePermission('contacts:browse'),
    validateParams(groupIdParamSchema),
    controller.getGroup,
  );
  router.patch(
    '/:groupId',
    requirePermission('contacts:write'),
    requireCsrf,
    validateParams(groupIdParamSchema),
    validateBody(updateGroupSchema),
    controller.updateGroup,
  );
  router.post(
    '/:groupId/archive',
    requirePermission('contacts:write'),
    requireCsrf,
    validateParams(groupIdParamSchema),
    controller.archiveGroup,
  );
  router.post(
    '/:groupId/restore',
    requirePermission('contacts:write'),
    requireCsrf,
    validateParams(groupIdParamSchema),
    controller.restoreGroup,
  );
  router.get(
    '/:groupId/members',
    requirePermission('contacts:browse'),
    validateParams(groupIdParamSchema),
    validateQuery(listGroupMembersQuerySchema),
    controller.listMembers,
  );
  router.post(
    '/:groupId/members',
    requirePermission('contacts:write'),
    requireCsrf,
    validateParams(groupIdParamSchema),
    validateBody(addGroupMembersSchema),
    controller.addMembers,
  );
  router.delete(
    '/:groupId/members/:contactId',
    requirePermission('contacts:write'),
    requireCsrf,
    validateParams(groupMemberParamSchema),
    controller.removeMember,
  );

  return router;
}
