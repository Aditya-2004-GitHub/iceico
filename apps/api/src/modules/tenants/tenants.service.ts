import { MembershipStatus, TenantStatus } from '@whatsapp-saas/database';
import type { ApiEnv } from '../../config/env.js';
import { ForbiddenError } from '../../common/errors/app-error.js';
import { signAccessToken } from '../auth/auth.crypto.js';
import type { TenantsRepository } from './tenants.repository.js';

export class TenantsService {
  constructor(
    private readonly repo: TenantsRepository,
    private readonly env: ApiEnv,
  ) {}

  async getMemberships(userId: string) {
    const memberships = await this.repo.findUserMemberships(userId);
    return memberships.map((m) => ({
      membershipId: m.id,
      tenantId: m.tenant.id,
      tenantName: m.tenant.name,
      tenantSlug: m.tenant.slug,
      timezone: m.tenant.timezone,
      roleId: m.role.id,
      roleName: m.role.name,
      permissions: m.role.permissions.map((rp) => rp.permission.key),
    }));
  }

  async switchTenant(
    userId: string,
    sessionId: string,
    isPlatformAdmin: boolean,
    targetTenantId: string,
    ip?: string,
  ) {
    const membership = await this.repo.findAuthorizedMembership(userId, targetTenantId);

    if (
      !membership ||
      membership.status !== MembershipStatus.ACTIVE ||
      membership.tenant.deletedAt !== null ||
      membership.tenant.status !== TenantStatus.ACTIVE
    ) {
      throw new ForbiddenError('Tenant access denied', 'TENANT_ACCESS_DENIED');
    }

    await this.repo.updateSessionActiveTenant(sessionId, targetTenantId);

    const accessToken = signAccessToken(
      {
        sub: userId,
        sid: sessionId,
        tid: targetTenantId,
        pa: isPlatformAdmin,
      },
      this.env.ACCESS_TOKEN_SECRET,
      this.env.ACCESS_TOKEN_TTL_SECONDS,
    );

    await this.repo.recordAudit({
      tenantId: targetTenantId,
      actorUserId: userId,
      action: 'tenant.switched',
      resourceType: 'tenant',
      resourceId: targetTenantId,
      ip,
    });

    return {
      accessToken,
      activeTenant: {
        id: membership.tenant.id,
        name: membership.tenant.name,
        slug: membership.tenant.slug,
        roleId: membership.role.id,
        roleName: membership.role.name,
        permissions: membership.role.permissions.map((rp) => rp.permission.key),
      },
    };
  }

  /**
   * Reusable RBAC escalation guard: prevents tenant actors from assigning
   * platform-level permissions, cross-tenant roles, or permissions they do not hold.
   */
  async assertSafeRoleAssignment(params: {
    actorTenantId: string;
    actorPermissions: Set<string>;
    actorIsPlatformAdmin: boolean;
    targetRoleId: string;
  }): Promise<void> {
    const targetRole = await this.repo.findRoleWithPermissions(
      params.targetRoleId,
      params.actorTenantId,
    );
    if (!targetRole) {
      throw new ForbiddenError('Target role is not assignable', 'ROLE_NOT_ASSIGNABLE');
    }

    if (targetRole.tenantId !== null && targetRole.tenantId !== params.actorTenantId) {
      throw new ForbiddenError('Cannot assign role from another tenant', 'ROLE_ESCALATION');
    }

    const targetPermKeys = targetRole.permissions.map((rp) => rp.permission.key);
    for (const key of targetPermKeys) {
      if (key.startsWith('platform:') && !params.actorIsPlatformAdmin) {
        throw new ForbiddenError(
          'Tenant users cannot assign platform-level permissions',
          'PLATFORM_PERMISSION_PROTECTED',
        );
      }
      if (!params.actorIsPlatformAdmin && !params.actorPermissions.has(key)) {
        throw new ForbiddenError(
          `Cannot assign role with unheld permission: ${key}`,
          'ROLE_ESCALATION',
        );
      }
    }
  }
}
