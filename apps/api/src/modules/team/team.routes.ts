import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import type { DatabaseService, PrismaClient } from '@whatsapp-saas/database';
import type { ApiEnv } from '../../config/env.js';
import type { MailAdapter } from '../../infrastructure/mail/mail.adapter.js';
import { createRequireAuthMiddleware } from '../../common/middleware/auth.middleware.js';
import { createRequireTenantMiddleware } from '../../common/middleware/tenant.middleware.js';
import { requirePermission } from '../../common/middleware/rbac.middleware.js';
import { requireCsrf } from '../../common/middleware/csrf.middleware.js';
import {
  validateBody,
  validateParams,
  validateQuery,
} from '../../common/middleware/validate.middleware.js';
import { buildErrorResponse } from '../../common/utils/api-response.js';
import { TeamRepository } from './team.repository.js';
import { TeamService } from './team.service.js';
import { TeamController } from './team.controller.js';
import {
  acceptInvitationSchema,
  inspectInvitationQuerySchema,
  invitationIdParamSchema,
  inviteMemberSchema,
  membershipIdParamSchema,
  updateMemberRoleSchema,
} from './team.schema.js';

export function createTeamRouter(
  prisma: PrismaClient,
  env: ApiEnv,
  db: DatabaseService,
  mailAdapter: MailAdapter,
  onAccessRevoked?: () => Promise<void> | void,
): Router {
  const router = Router();
  const requireAuth = createRequireAuthMiddleware(prisma, env);
  const requireTenant = createRequireTenantMiddleware(db);

  const repository = new TeamRepository(prisma, db);
  const service = new TeamService(repository, mailAdapter, onAccessRevoked);
  const controller = new TeamController(service, prisma, env);

  const invitationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      const requestId = typeof res.locals.requestId === 'string' ? res.locals.requestId : 'unknown';
      res
        .status(429)
        .json(
          buildErrorResponse(
            'INVITATION_RATE_LIMITED',
            'Too many invitation attempts; please try again later',
            requestId,
          ),
        );
    },
  });

  // Public / token-based invitation inspection & acceptance
  router.get(
    '/invitations/inspect',
    invitationLimiter,
    validateQuery(inspectInvitationQuerySchema),
    controller.inspectInvitation,
  );
  router.post(
    '/invitations/accept',
    invitationLimiter,
    requireCsrf,
    validateBody(acceptInvitationSchema),
    controller.acceptInvitation,
  );

  // Tenant-scoped team management
  router.get(
    '/roles',
    requireAuth,
    requireTenant,
    requirePermission('team:read'),
    controller.listRoles,
  );
  router.get(
    '/members',
    requireAuth,
    requireTenant,
    requirePermission('team:read'),
    controller.listMembers,
  );
  router.get(
    '/invitations',
    requireAuth,
    requireTenant,
    requirePermission('team:read'),
    controller.listInvitations,
  );
  router.post(
    '/invitations',
    requireAuth,
    requireTenant,
    requirePermission('team:manage'),
    requireCsrf,
    validateBody(inviteMemberSchema),
    controller.inviteMember,
  );
  router.post(
    '/invitations/:invitationId/resend',
    requireAuth,
    requireTenant,
    requirePermission('team:manage'),
    requireCsrf,
    validateParams(invitationIdParamSchema),
    controller.resendInvitation,
  );
  router.post(
    '/invitations/:invitationId/revoke',
    requireAuth,
    requireTenant,
    requirePermission('team:manage'),
    requireCsrf,
    validateParams(invitationIdParamSchema),
    controller.revokeInvitation,
  );
  router.patch(
    '/members/:membershipId/role',
    requireAuth,
    requireTenant,
    requirePermission('team:manage'),
    requireCsrf,
    validateParams(membershipIdParamSchema),
    validateBody(updateMemberRoleSchema),
    controller.updateMemberRole,
  );
  router.post(
    '/members/:membershipId/deactivate',
    requireAuth,
    requireTenant,
    requirePermission('team:manage'),
    requireCsrf,
    validateParams(membershipIdParamSchema),
    controller.deactivateMember,
  );

  return router;
}
