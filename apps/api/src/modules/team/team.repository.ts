import {
  type DatabaseService,
  InvitationStatus,
  MembershipStatus,
  type Prisma,
  type PrismaClient,
  TenantStatus,
  UserStatus,
} from '@whatsapp-saas/database';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../common/errors/app-error.js';

export interface TeamRoleDto {
  id: string;
  name: string;
  isSystem: boolean;
  permissions: string[];
}

export interface TeamMemberDto {
  membershipId: string;
  userId: string;
  email: string;
  name: string;
  userStatus: string;
  membershipStatus: string;
  roleId: string;
  roleName: string;
  assignedConversationsCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface TeamInvitationDto {
  id: string;
  email: string;
  name: string | null;
  roleId: string;
  roleName: string;
  status: 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';
  invitedByName: string;
  invitedByEmail: string;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export class TeamRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly db: DatabaseService,
  ) {}

  async listRoles(tenantId: string): Promise<TeamRoleDto[]> {
    const roles = await this.db.withTenantContext(tenantId, (tx) =>
      tx.role.findMany({
        where: {
          OR: [{ tenantId: null, isSystem: true }, { tenantId }],
        },
        include: {
          permissions: {
            include: { permission: { select: { key: true } } },
          },
        },
        orderBy: [{ isSystem: 'desc' }, { name: 'asc' }],
      }),
    );

    return roles
      .filter((r) => !r.permissions.some((rp) => rp.permission.key === 'platform:admin'))
      .map((r) => ({
        id: r.id,
        name: r.name,
        isSystem: r.isSystem,
        permissions: r.permissions.map((rp) => rp.permission.key).sort(),
      }));
  }

  async listMembers(tenantId: string): Promise<TeamMemberDto[]> {
    const rows = await this.db.withTenantContext(tenantId, (tx) =>
      tx.tenantMembership.findMany({
        where: { tenantId },
        include: {
          user: {
            select: { id: true, email: true, name: true, status: true, deletedAt: true },
          },
          role: { select: { id: true, name: true } },
          _count: {
            select: { assignedConversations: true },
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    );

    return rows
      .filter((m) => m.user.deletedAt === null)
      .map((m) => ({
        membershipId: m.id,
        userId: m.userId,
        email: m.user.email,
        name: m.user.name,
        userStatus: m.user.status,
        membershipStatus: m.status,
        roleId: m.roleId,
        roleName: m.role.name,
        assignedConversationsCount: m._count.assignedConversations,
        createdAt: m.createdAt.toISOString(),
        updatedAt: m.updatedAt.toISOString(),
      }));
  }

  async listInvitations(tenantId: string): Promise<TeamInvitationDto[]> {
    const now = new Date();
    const rows = await this.db.withTenantContext(tenantId, (tx) =>
      tx.tenantInvitation.findMany({
        where: { tenantId },
        include: {
          role: { select: { id: true, name: true } },
          invitedBy: { select: { id: true, name: true, email: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 100,
      }),
    );

    return rows.map((inv) => {
      const effectiveStatus =
        inv.status === InvitationStatus.PENDING && inv.expiresAt <= now ? 'EXPIRED' : inv.status;
      return {
        id: inv.id,
        email: inv.email,
        name: inv.name,
        roleId: inv.roleId,
        roleName: inv.role.name,
        status: effectiveStatus,
        invitedByName: inv.invitedBy.name,
        invitedByEmail: inv.invitedBy.email,
        expiresAt: inv.expiresAt.toISOString(),
        acceptedAt: inv.acceptedAt ? inv.acceptedAt.toISOString() : null,
        revokedAt: inv.revokedAt ? inv.revokedAt.toISOString() : null,
        createdAt: inv.createdAt.toISOString(),
      };
    });
  }

  private async validateAssignableRole(
    tx: Prisma.TransactionClient,
    tenantId: string,
    roleId: string,
    actorPermissions: ReadonlySet<string>,
  ): Promise<{ id: string; name: string; permissions: string[] }> {
    const role = await tx.role.findFirst({
      where: {
        id: roleId,
        OR: [{ tenantId: null, isSystem: true }, { tenantId }],
      },
      include: {
        permissions: {
          include: { permission: { select: { key: true } } },
        },
      },
    });
    if (!role) {
      throw new NotFoundError('Selected role not found for this business workspace');
    }
    const rolePerms = role.permissions.map((rp) => rp.permission.key);
    if (rolePerms.includes('platform:admin')) {
      throw new ForbiddenError('Platform-admin roles cannot be assigned within a workspace');
    }
    for (const perm of rolePerms) {
      if (!actorPermissions.has(perm)) {
        throw new ForbiddenError(
          'You cannot assign a role with permissions you do not hold',
          'ROLE_ESCALATION_FORBIDDEN',
        );
      }
    }
    return { id: role.id, name: role.name, permissions: rolePerms };
  }

  async createInvitation(params: {
    tenantId: string;
    actorUserId: string;
    actorPermissions: ReadonlySet<string>;
    email: string;
    name?: string;
    roleId: string;
    tokenHash: string;
    expiresAt: Date;
    ip?: string;
  }): Promise<{
    invitation: TeamInvitationDto;
    tenantName: string;
    inviterName: string;
  }> {
    const normalizedEmail = params.email.trim().toLowerCase();

    const inviter = await this.prisma.user.findUnique({
      where: { id: params.actorUserId },
      select: { name: true },
    });

    return this.db.withTenantAndUserContext(params.tenantId, params.actorUserId, async (tx) => {
      const tenant = await tx.tenant.findUnique({
        where: { id: params.tenantId },
        select: { id: true, name: true, status: true, deletedAt: true },
      });
      if (!tenant || tenant.deletedAt !== null || tenant.status !== TenantStatus.ACTIVE) {
        throw new NotFoundError('Business workspace not found or inactive');
      }

      const role = await this.validateAssignableRole(
        tx,
        params.tenantId,
        params.roleId,
        params.actorPermissions,
      );

      const existingMember = await tx.tenantMembership.findFirst({
        where: {
          tenantId: params.tenantId,
          user: { email: normalizedEmail, deletedAt: null },
          status: MembershipStatus.ACTIVE,
        },
        select: { id: true },
      });
      if (existingMember) {
        throw new ConflictError(
          'This employee is already an active member of your workspace',
          'ALREADY_TEAM_MEMBER',
        );
      }

      const now = new Date();
      await tx.tenantInvitation.updateMany({
        where: {
          tenantId: params.tenantId,
          email: normalizedEmail,
          status: InvitationStatus.PENDING,
        },
        data: {
          status: InvitationStatus.REVOKED,
          revokedAt: now,
          revokedByUserId: params.actorUserId,
        },
      });

      const created = await tx.tenantInvitation.create({
        data: {
          tenantId: params.tenantId,
          email: normalizedEmail,
          name: params.name?.trim() || null,
          roleId: role.id,
          invitedByUserId: params.actorUserId,
          tokenHash: params.tokenHash,
          status: InvitationStatus.PENDING,
          expiresAt: params.expiresAt,
        },
        include: {
          role: { select: { id: true, name: true } },
          invitedBy: { select: { id: true, name: true, email: true } },
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId: params.tenantId,
          actorUserId: params.actorUserId,
          action: 'team.invitation_created',
          resourceType: 'tenant_invitation',
          resourceId: created.id,
          metadataJson: {
            email: normalizedEmail,
            roleId: role.id,
            roleName: role.name,
            expiresAt: params.expiresAt.toISOString(),
          },
          ip: params.ip,
        },
      });

      return {
        invitation: {
          id: created.id,
          email: created.email,
          name: created.name,
          roleId: created.roleId,
          roleName: created.role.name,
          status: 'PENDING',
          invitedByName: created.invitedBy.name,
          invitedByEmail: created.invitedBy.email,
          expiresAt: created.expiresAt.toISOString(),
          acceptedAt: null,
          revokedAt: null,
          createdAt: created.createdAt.toISOString(),
        },
        tenantName: tenant.name,
        inviterName: inviter?.name ?? created.invitedBy.name,
      };
    });
  }

  async resendInvitation(params: {
    tenantId: string;
    actorUserId: string;
    invitationId: string;
    tokenHash: string;
    expiresAt: Date;
    ip?: string;
  }): Promise<{
    invitation: TeamInvitationDto;
    tenantName: string;
    inviterName: string;
  }> {
    return this.db.withTenantAndUserContext(params.tenantId, params.actorUserId, async (tx) => {
      const existing = await tx.tenantInvitation.findFirst({
        where: { id: params.invitationId, tenantId: params.tenantId },
        include: {
          tenant: { select: { name: true } },
          role: { select: { id: true, name: true } },
          invitedBy: { select: { id: true, name: true, email: true } },
        },
      });
      if (!existing) {
        throw new NotFoundError('Invitation not found');
      }
      if (
        existing.status === InvitationStatus.ACCEPTED ||
        existing.status === InvitationStatus.REVOKED
      ) {
        throw new AppError(
          422,
          'INVITATION_NOT_RESENDABLE',
          `Cannot resend an invitation with status ${existing.status}`,
        );
      }

      const updated = await tx.tenantInvitation.update({
        where: { id: existing.id },
        data: {
          tokenHash: params.tokenHash,
          status: InvitationStatus.PENDING,
          expiresAt: params.expiresAt,
        },
        include: {
          role: { select: { id: true, name: true } },
          invitedBy: { select: { id: true, name: true, email: true } },
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId: params.tenantId,
          actorUserId: params.actorUserId,
          action: 'team.invitation_resent',
          resourceType: 'tenant_invitation',
          resourceId: updated.id,
          metadataJson: {
            email: updated.email,
            roleName: updated.role.name,
            expiresAt: params.expiresAt.toISOString(),
          },
          ip: params.ip,
        },
      });

      return {
        invitation: {
          id: updated.id,
          email: updated.email,
          name: updated.name,
          roleId: updated.roleId,
          roleName: updated.role.name,
          status: 'PENDING',
          invitedByName: updated.invitedBy.name,
          invitedByEmail: updated.invitedBy.email,
          expiresAt: updated.expiresAt.toISOString(),
          acceptedAt: null,
          revokedAt: null,
          createdAt: updated.createdAt.toISOString(),
        },
        tenantName: existing.tenant.name,
        inviterName: updated.invitedBy.name,
      };
    });
  }

  async revokeInvitation(params: {
    tenantId: string;
    actorUserId: string;
    invitationId: string;
    ip?: string;
  }): Promise<TeamInvitationDto> {
    return this.db.withTenantAndUserContext(params.tenantId, params.actorUserId, async (tx) => {
      const existing = await tx.tenantInvitation.findFirst({
        where: { id: params.invitationId, tenantId: params.tenantId },
      });
      if (!existing) {
        throw new NotFoundError('Invitation not found');
      }
      if (existing.status === InvitationStatus.ACCEPTED) {
        throw new AppError(422, 'INVITATION_ALREADY_ACCEPTED', 'Invitation was already accepted');
      }
      if (existing.status === InvitationStatus.REVOKED) {
        throw new AppError(422, 'INVITATION_ALREADY_REVOKED', 'Invitation was already revoked');
      }

      const now = new Date();
      const updated = await tx.tenantInvitation.update({
        where: { id: existing.id },
        data: {
          status: InvitationStatus.REVOKED,
          revokedAt: now,
          revokedByUserId: params.actorUserId,
        },
        include: {
          role: { select: { id: true, name: true } },
          invitedBy: { select: { id: true, name: true, email: true } },
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId: params.tenantId,
          actorUserId: params.actorUserId,
          action: 'team.invitation_revoked',
          resourceType: 'tenant_invitation',
          resourceId: updated.id,
          metadataJson: { email: updated.email },
          ip: params.ip,
        },
      });

      return {
        id: updated.id,
        email: updated.email,
        name: updated.name,
        roleId: updated.roleId,
        roleName: updated.role.name,
        status: 'REVOKED',
        invitedByName: updated.invitedBy.name,
        invitedByEmail: updated.invitedBy.email,
        expiresAt: updated.expiresAt.toISOString(),
        acceptedAt: null,
        revokedAt: updated.revokedAt ? updated.revokedAt.toISOString() : null,
        createdAt: updated.createdAt.toISOString(),
      };
    });
  }

  private async resolveInvitationRefByTokenHash(
    tokenHash: string,
  ): Promise<{ id: string; tenantId: string } | null> {
    const rows = await this.db.client.$queryRaw<Array<{ id: string; tenant_id: string }>>`
      SELECT id, tenant_id FROM lookup_tenant_invitation_by_token_hash(${tokenHash})
    `;
    const row = rows[0];
    if (!row) return null;
    return { id: row.id, tenantId: row.tenant_id };
  }

  async inspectInvitationByTokenHash(tokenHash: string) {
    const ref = await this.resolveInvitationRefByTokenHash(tokenHash);
    if (!ref) {
      throw new NotFoundError('Invitation not found or workspace unavailable');
    }

    return this.db.withTenantContext(ref.tenantId, async (tx) => {
      const inv = await tx.tenantInvitation.findFirst({
        where: { id: ref.id, tenantId: ref.tenantId },
        include: {
          tenant: { select: { id: true, name: true, status: true, deletedAt: true } },
          role: { select: { id: true, name: true } },
        },
      });
      if (!inv || inv.tenant.deletedAt !== null || inv.tenant.status !== TenantStatus.ACTIVE) {
        throw new NotFoundError('Invitation not found or workspace unavailable');
      }

      const now = new Date();
      const effectiveStatus =
        inv.status === InvitationStatus.PENDING && inv.expiresAt <= now ? 'EXPIRED' : inv.status;

      const existingUser = await tx.user.findUnique({
        where: { email: inv.email.toLowerCase() },
        select: { id: true, deletedAt: true },
      });

      return {
        status: effectiveStatus,
        email: inv.email,
        name: inv.name,
        tenantName: inv.tenant.name,
        roleName: inv.role.name,
        expiresAt: inv.expiresAt.toISOString(),
        requiresAccountCreation: !existingUser || existingUser.deletedAt !== null,
      };
    });
  }

  async findInvitationForAcceptance(tokenHash: string) {
    const ref = await this.resolveInvitationRefByTokenHash(tokenHash);
    if (!ref) {
      throw new NotFoundError('Invalid or unavailable invitation');
    }

    return this.db.withTenantContext(ref.tenantId, async (tx) => {
      const inv = await tx.tenantInvitation.findFirst({
        where: { id: ref.id, tenantId: ref.tenantId },
        include: {
          tenant: { select: { id: true, name: true, status: true, deletedAt: true } },
          role: { select: { id: true, name: true } },
        },
      });
      if (!inv || inv.tenant.deletedAt !== null || inv.tenant.status !== TenantStatus.ACTIVE) {
        throw new NotFoundError('Invalid or unavailable invitation');
      }
      if (inv.status === InvitationStatus.REVOKED) {
        throw new AppError(410, 'INVITATION_REVOKED', 'This invitation has been revoked');
      }
      if (inv.status === InvitationStatus.ACCEPTED) {
        throw new AppError(409, 'INVITATION_ALREADY_USED', 'This invitation has already been used');
      }
      if (inv.status === InvitationStatus.EXPIRED || inv.expiresAt <= new Date()) {
        throw new AppError(410, 'INVITATION_EXPIRED', 'This invitation has expired');
      }

      const existingUser = await tx.user.findUnique({
        where: { email: inv.email.toLowerCase() },
        select: {
          id: true,
          email: true,
          name: true,
          passwordHash: true,
          status: true,
          deletedAt: true,
        },
      });

      return { invitation: inv, existingUser };
    });
  }

  async completeInvitationAcceptance(params: {
    invitationId: string;
    tenantId: string;
    roleId: string;
    email: string;
    existingUserId: string | null;
    newUserName?: string;
    newUserPasswordHash?: string;
    ip?: string;
  }): Promise<{ userId: string; email: string; name: string; tenantId: string }> {
    const now = new Date();
    const normalizedEmail = params.email.toLowerCase();

    const userRecord = await this.db.withTenantContext(params.tenantId, async (tx) => {
      const claimed = await tx.tenantInvitation.updateMany({
        where: {
          id: params.invitationId,
          tenantId: params.tenantId,
          status: InvitationStatus.PENDING,
          expiresAt: { gt: now },
        },
        data: {
          status: InvitationStatus.ACCEPTED,
          acceptedAt: now,
        },
      });
      if (claimed.count !== 1) {
        throw new AppError(
          409,
          'INVITATION_UNAVAILABLE',
          'This invitation is no longer valid or has already been accepted',
        );
      }

      let user: { id: string; email: string; name: string };
      if (params.existingUserId) {
        user = await tx.user.update({
          where: { id: params.existingUserId },
          data: {
            status: UserStatus.ACTIVE,
            emailVerifiedAt: now,
          },
          select: { id: true, email: true, name: true },
        });
      } else {
        if (!params.newUserName || !params.newUserPasswordHash) {
          throw new ValidationError('Full name and password are required to create your account');
        }
        user = await tx.user.create({
          data: {
            email: normalizedEmail,
            name: params.newUserName,
            passwordHash: params.newUserPasswordHash,
            status: UserStatus.ACTIVE,
            emailVerifiedAt: now,
          },
          select: { id: true, email: true, name: true },
        });
      }

      await tx.tenantInvitation.update({
        where: { id: params.invitationId },
        data: { acceptedByUserId: user.id },
      });

      await tx.$executeRaw`SELECT set_config('app.current_user_id', ${user.id}, true)`;

      await tx.tenantMembership.upsert({
        where: {
          tenantId_userId: {
            tenantId: params.tenantId,
            userId: user.id,
          },
        },
        update: {
          roleId: params.roleId,
          status: MembershipStatus.ACTIVE,
        },
        create: {
          tenantId: params.tenantId,
          userId: user.id,
          roleId: params.roleId,
          status: MembershipStatus.ACTIVE,
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId: params.tenantId,
          actorUserId: user.id,
          action: 'team.invitation_accepted',
          resourceType: 'tenant_invitation',
          resourceId: params.invitationId,
          metadataJson: { email: user.email, roleId: params.roleId },
          ip: params.ip,
        },
      });

      return user;
    });

    return {
      userId: userRecord.id,
      email: userRecord.email,
      name: userRecord.name,
      tenantId: params.tenantId,
    };
  }

  async updateMemberRole(params: {
    tenantId: string;
    actorUserId: string;
    actorPermissions: ReadonlySet<string>;
    membershipId: string;
    roleId: string;
    ip?: string;
  }): Promise<TeamMemberDto> {
    const updatedUserId = await this.db.withTenantAndUserContext(
      params.tenantId,
      params.actorUserId,
      async (tx) => {
        const target = await tx.tenantMembership.findFirst({
          where: { id: params.membershipId, tenantId: params.tenantId },
          include: {
            user: { select: { id: true, email: true, name: true, status: true, deletedAt: true } },
            role: { select: { id: true, name: true } },
          },
        });
        if (!target || target.user.deletedAt !== null) {
          throw new NotFoundError('Team member not found in this workspace');
        }
        if (target.userId === params.actorUserId) {
          throw new ForbiddenError(
            'You cannot modify your own workspace role',
            'SELF_ROLE_CHANGE_FORBIDDEN',
          );
        }

        const nextRole = await this.validateAssignableRole(
          tx,
          params.tenantId,
          params.roleId,
          params.actorPermissions,
        );

        if (target.role.name === 'Tenant Owner' && nextRole.name !== 'Tenant Owner') {
          const activeOwnerCount = await tx.tenantMembership.count({
            where: {
              tenantId: params.tenantId,
              status: MembershipStatus.ACTIVE,
              role: { name: 'Tenant Owner' },
              user: { deletedAt: null },
            },
          });
          if (activeOwnerCount <= 1) {
            throw new AppError(
              422,
              'LAST_TENANT_OWNER',
              'Cannot change the role of the last active Tenant Owner',
            );
          }
        }

        await tx.tenantMembership.update({
          where: { id: target.id },
          data: { roleId: nextRole.id },
        });

        await tx.auditLog.create({
          data: {
            tenantId: params.tenantId,
            actorUserId: params.actorUserId,
            action: 'team.member_role_updated',
            resourceType: 'tenant_membership',
            resourceId: target.id,
            metadataJson: {
              targetUserId: target.userId,
              previousRoleName: target.role.name,
              newRoleName: nextRole.name,
            },
            ip: params.ip,
          },
        });

        return target.userId;
      },
    );

    // Revoke active sessions for the user so stale role/permissions do not linger
    await this.prisma.session.updateMany({
      where: { userId: updatedUserId, activeTenantId: params.tenantId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    const members = await this.listMembers(params.tenantId);
    const found = members.find((m) => m.membershipId === params.membershipId);
    if (!found) {
      throw new NotFoundError('Team member not found');
    }
    return found;
  }

  async deactivateMember(params: {
    tenantId: string;
    actorUserId: string;
    membershipId: string;
    ip?: string;
  }): Promise<TeamMemberDto> {
    const targetUserId = await this.db.withTenantAndUserContext(
      params.tenantId,
      params.actorUserId,
      async (tx) => {
        const target = await tx.tenantMembership.findFirst({
          where: { id: params.membershipId, tenantId: params.tenantId },
          include: {
            user: { select: { id: true, email: true, deletedAt: true } },
            role: { select: { id: true, name: true } },
          },
        });
        if (!target || target.user.deletedAt !== null) {
          throw new NotFoundError('Team member not found in this workspace');
        }
        if (target.userId === params.actorUserId) {
          throw new ForbiddenError(
            'You cannot deactivate your own membership',
            'SELF_DEACTIVATION_FORBIDDEN',
          );
        }
        if (target.role.name === 'Tenant Owner' && target.status === MembershipStatus.ACTIVE) {
          const activeOwnerCount = await tx.tenantMembership.count({
            where: {
              tenantId: params.tenantId,
              status: MembershipStatus.ACTIVE,
              role: { name: 'Tenant Owner' },
              user: { deletedAt: null },
            },
          });
          if (activeOwnerCount <= 1) {
            throw new AppError(
              422,
              'LAST_TENANT_OWNER',
              'Cannot deactivate the last active Tenant Owner',
            );
          }
        }

        await tx.tenantMembership.update({
          where: { id: target.id },
          data: { status: MembershipStatus.SUSPENDED },
        });

        await tx.conversation.updateMany({
          where: { tenantId: params.tenantId, assignedUserId: target.userId },
          data: { assignedUserId: null },
        });

        await tx.auditLog.create({
          data: {
            tenantId: params.tenantId,
            actorUserId: params.actorUserId,
            action: 'team.member_deactivated',
            resourceType: 'tenant_membership',
            resourceId: target.id,
            metadataJson: {
              targetUserId: target.userId,
              email: target.user.email,
              roleName: target.role.name,
            },
            ip: params.ip,
          },
        });

        return target.userId;
      },
    );

    await this.prisma.session.updateMany({
      where: { userId: targetUserId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    const members = await this.listMembers(params.tenantId);
    const found = members.find((m) => m.membershipId === params.membershipId);
    if (!found) {
      throw new NotFoundError('Team member not found');
    }
    return found;
  }
}
