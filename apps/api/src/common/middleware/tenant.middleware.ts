import type { NextFunction, Request, Response } from 'express';
import { type DatabaseService, MembershipStatus, TenantStatus } from '@whatsapp-saas/database';
import { ForbiddenError, UnauthorizedError } from '../errors/app-error.js';

/**
 * Verifies active tenant membership inside an RLS-enforced transaction
 * (`withTenantAndUserContext`) and only then exposes `req.tenant` and `req.tenantDb`.
 * Requires a DatabaseService (no unscoped global Prisma fallback).
 */
export function createRequireTenantMiddleware(db: DatabaseService) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      if (!req.auth) {
        next(new UnauthorizedError('Authentication required'));
        return;
      }

      const activeTenantId = req.auth.activeTenantId;
      if (!activeTenantId) {
        next(new ForbiddenError('No active tenant selected', 'TENANT_CONTEXT_REQUIRED'));
        return;
      }

      const userId = req.auth.userId;
      const membership = await db.withTenantAndUserContext(activeTenantId, userId, (tx) =>
        tx.tenantMembership.findUnique({
          where: {
            tenantId_userId: {
              tenantId: activeTenantId,
              userId,
            },
          },
          include: {
            tenant: {
              select: { id: true, status: true, deletedAt: true },
            },
            role: {
              include: {
                permissions: {
                  include: {
                    permission: { select: { key: true } },
                  },
                },
              },
            },
          },
        }),
      );

      if (
        !membership ||
        membership.status !== MembershipStatus.ACTIVE ||
        membership.tenant.deletedAt !== null ||
        membership.tenant.status !== TenantStatus.ACTIVE
      ) {
        next(new ForbiddenError('Tenant access denied', 'TENANT_ACCESS_DENIED'));
        return;
      }

      const permissions = new Set(membership.role.permissions.map((rp) => rp.permission.key));

      req.tenant = {
        tenantId: membership.tenantId,
        membershipId: membership.id,
        roleId: membership.roleId,
        roleName: membership.role.name,
        permissions,
      };

      req.tenantDb = {
        run: (fn) => db.withTenantContext(membership.tenantId, fn),
      };

      next();
    } catch (error) {
      next(error);
    }
  };
}
