import {
  AppError,
  ForbiddenError,
  UnauthorizedError,
  ValidationError,
} from '../../common/errors/app-error.js';
import type { MailAdapter } from '../../infrastructure/mail/mail.adapter.js';
import {
  generateOpaqueToken,
  hashPassword,
  hashToken,
  verifyPassword,
} from '../auth/auth.crypto.js';
import type { TeamRepository } from './team.repository.js';
import type { AcceptInvitationDto, InviteMemberDto, UpdateMemberRoleDto } from './team.schema.js';

const INVITATION_TTL_HOURS = 72;

function validatePasswordStrength(password: string): void {
  const strong = /[a-z]/.test(password) && /[A-Z]/.test(password) && /\d/.test(password);
  if (!strong) {
    throw new ValidationError('Password must contain uppercase, lowercase, and numeric characters');
  }
}

export class TeamService {
  constructor(
    private readonly repository: TeamRepository,
    private readonly mail: MailAdapter,
    private readonly onAccessRevoked?: () => Promise<void> | void,
  ) {}

  listRoles(tenantId: string) {
    return this.repository.listRoles(tenantId);
  }

  listMembers(tenantId: string) {
    return this.repository.listMembers(tenantId);
  }

  listInvitations(tenantId: string) {
    return this.repository.listInvitations(tenantId);
  }

  async inviteMember(params: {
    tenantId: string;
    actorUserId: string;
    actorPermissions: ReadonlySet<string>;
    dto: InviteMemberDto;
    ip?: string;
  }) {
    const rawToken = generateOpaqueToken();
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + INVITATION_TTL_HOURS * 60 * 60 * 1000);

    const created = await this.repository.createInvitation({
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorPermissions: params.actorPermissions,
      email: params.dto.email,
      name: params.dto.name,
      roleId: params.dto.roleId,
      tokenHash,
      expiresAt,
      ip: params.ip,
    });

    await this.mail.sendTeamInvitationEmail?.({
      to: created.invitation.email,
      recipientName: created.invitation.name,
      tenantName: created.tenantName,
      roleName: created.invitation.roleName,
      inviterName: created.inviterName,
      token: rawToken,
      expiresInHours: INVITATION_TTL_HOURS,
    });

    return created.invitation;
  }

  async resendInvitation(params: {
    tenantId: string;
    actorUserId: string;
    invitationId: string;
    ip?: string;
  }) {
    const rawToken = generateOpaqueToken();
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + INVITATION_TTL_HOURS * 60 * 60 * 1000);

    const resent = await this.repository.resendInvitation({
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      invitationId: params.invitationId,
      tokenHash,
      expiresAt,
      ip: params.ip,
    });

    await this.mail.sendTeamInvitationEmail?.({
      to: resent.invitation.email,
      recipientName: resent.invitation.name,
      tenantName: resent.tenantName,
      roleName: resent.invitation.roleName,
      inviterName: resent.inviterName,
      token: rawToken,
      expiresInHours: INVITATION_TTL_HOURS,
    });

    return resent.invitation;
  }

  revokeInvitation(params: {
    tenantId: string;
    actorUserId: string;
    invitationId: string;
    ip?: string;
  }) {
    return this.repository.revokeInvitation(params);
  }

  inspectInvitation(rawToken: string) {
    return this.repository.inspectInvitationByTokenHash(hashToken(rawToken));
  }

  async acceptInvitation(params: {
    dto: AcceptInvitationDto;
    authenticatedUser?: { userId: string } | null;
    ip?: string;
  }) {
    const tokenHash = hashToken(params.dto.token);
    const { invitation, existingUser } =
      await this.repository.findInvitationForAcceptance(tokenHash);

    if (existingUser && existingUser.deletedAt === null) {
      if (existingUser.status === 'SUSPENDED') {
        throw new ForbiddenError('Your user account is suspended');
      }

      if (params.authenticatedUser) {
        if (params.authenticatedUser.userId !== existingUser.id) {
          throw new ForbiddenError(
            'Signed-in account does not match the invited email address',
            'INVITATION_EMAIL_MISMATCH',
          );
        }
      } else {
        if (!params.dto.password) {
          throw new UnauthorizedError(
            'Please enter your existing account password to accept this invitation',
            'EXISTING_ACCOUNT_PASSWORD_REQUIRED',
          );
        }
        const ok = await verifyPassword(existingUser.passwordHash, params.dto.password);
        if (!ok) {
          throw new UnauthorizedError(
            'Invalid password for existing account',
            'INVALID_CREDENTIALS',
          );
        }
      }

      return this.repository.completeInvitationAcceptance({
        invitationId: invitation.id,
        tenantId: invitation.tenantId,
        roleId: invitation.roleId,
        email: invitation.email,
        existingUserId: existingUser.id,
        ip: params.ip,
      });
    }

    if (params.authenticatedUser) {
      throw new ForbiddenError(
        'Signed-in account does not match the invited email address',
        'INVITATION_EMAIL_MISMATCH',
      );
    }

    const name = params.dto.name?.trim() || invitation.name?.trim() || '';
    if (name.length < 2) {
      throw new ValidationError('Full name (at least 2 characters) is required');
    }
    if (!params.dto.password) {
      throw new ValidationError('Password is required to create your account');
    }
    validatePasswordStrength(params.dto.password);
    const passwordHash = await hashPassword(params.dto.password);

    const accepted = await this.repository.completeInvitationAcceptance({
      invitationId: invitation.id,
      tenantId: invitation.tenantId,
      roleId: invitation.roleId,
      email: invitation.email,
      existingUserId: null,
      newUserName: name,
      newUserPasswordHash: passwordHash,
      ip: params.ip,
    });

    if (!accepted.userId) {
      throw new AppError(500, 'INVITATION_ACCEPT_FAILED', 'Failed to complete invitation');
    }
    return accepted;
  }

  async updateMemberRole(params: {
    tenantId: string;
    actorUserId: string;
    actorPermissions: ReadonlySet<string>;
    membershipId: string;
    dto: UpdateMemberRoleDto;
    ip?: string;
  }) {
    const member = await this.repository.updateMemberRole({
      tenantId: params.tenantId,
      actorUserId: params.actorUserId,
      actorPermissions: params.actorPermissions,
      membershipId: params.membershipId,
      roleId: params.dto.roleId,
      ip: params.ip,
    });
    await this.onAccessRevoked?.();
    return member;
  }

  async deactivateMember(params: {
    tenantId: string;
    actorUserId: string;
    membershipId: string;
    ip?: string;
  }) {
    const member = await this.repository.deactivateMember(params);
    await this.onAccessRevoked?.();
    return member;
  }
}
