import { randomUUID } from 'node:crypto';
import { AuthTokenType, Prisma, UserStatus } from '@whatsapp-saas/database';
import type { ApiEnv } from '../../config/env.js';
import type { AppLogger } from '../../common/logger/logger.js';
import type { MailAdapter } from '../../infrastructure/mail/mail.adapter.js';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../common/errors/app-error.js';
import {
  generateOpaqueToken,
  hashPassword,
  hashToken,
  normalizeEmail,
  signAccessToken,
  verifyPassword,
} from './auth.crypto.js';
import { RefreshRotationConflictError, type AuthRepository } from './auth.repository.js';
import type { ChangePasswordDto, LoginDto, RegisterDto, ResetPasswordDto } from './auth.schema.js';

export interface RequestMetadata {
  ip?: string;
  userAgent?: string;
}

export interface SessionIssueResult {
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
  sessionId: string;
  activeTenantId: string | null;
}

export class AuthService {
  constructor(
    private readonly repo: AuthRepository,
    private readonly mail: MailAdapter,
    private readonly env: ApiEnv,
    private readonly logger?: AppLogger,
  ) {}

  async register(dto: RegisterDto, meta: RequestMetadata) {
    const email = normalizeEmail(dto.email);
    const passwordHash = await hashPassword(dto.password);

    let user: Awaited<ReturnType<AuthRepository['createUser']>>;
    try {
      user = await this.repo.createUser({
        email,
        passwordHash,
        name: dto.name,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictError('An account with this email already exists', 'EMAIL_EXISTS');
      }
      throw error;
    }

    const rawToken = generateOpaqueToken(32);
    const expiresAt = new Date(Date.now() + this.env.EMAIL_VERIFICATION_TTL_MINUTES * 60_000);

    await this.repo.createAuthToken({
      userId: user.id,
      type: AuthTokenType.EMAIL_VERIFICATION,
      tokenHash: hashToken(rawToken),
      expiresAt,
    });

    try {
      await this.mail.sendVerificationEmail({
        to: user.email,
        name: user.name,
        token: rawToken,
        expiresInMinutes: this.env.EMAIL_VERIFICATION_TTL_MINUTES,
      });
    } catch (mailError) {
      // Never expose raw token or internal mail provider error; user can retry via /resend-verification.
      this.logger?.warn(
        { userId: user.id, errName: mailError instanceof Error ? mailError.name : 'MailError' },
        'Verification email delivery failed; user may retry via resend-verification',
      );
    }

    await this.repo.recordAudit({
      actorUserId: user.id,
      action: 'auth.register',
      resourceType: 'user',
      resourceId: user.id,
      ip: meta.ip,
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        status: user.status,
      },
      message: 'Registration successful. Please verify your email address.',
    };
  }

  async verifyEmail(rawToken: string, meta: RequestMetadata) {
    const verifiedUserId = await this.repo.consumeEmailVerificationToken(hashToken(rawToken));
    if (!verifiedUserId) {
      throw new ValidationError('Invalid or expired verification token');
    }

    await this.repo.recordAudit({
      actorUserId: verifiedUserId,
      action: 'auth.email_verified',
      resourceType: 'user',
      resourceId: verifiedUserId,
      ip: meta.ip,
    });

    return { message: 'Email verified successfully.' };
  }

  async resendVerification(rawEmail: string) {
    const email = normalizeEmail(rawEmail);
    const user = await this.repo.findUserByEmail(email);

    if (user && user.deletedAt === null && user.status === UserStatus.PENDING_VERIFICATION) {
      const rawToken = generateOpaqueToken(32);
      const expiresAt = new Date(Date.now() + this.env.EMAIL_VERIFICATION_TTL_MINUTES * 60_000);
      await this.repo.createAuthToken({
        userId: user.id,
        type: AuthTokenType.EMAIL_VERIFICATION,
        tokenHash: hashToken(rawToken),
        expiresAt,
      });

      try {
        await this.mail.sendVerificationEmail({
          to: user.email,
          name: user.name,
          token: rawToken,
          expiresInMinutes: this.env.EMAIL_VERIFICATION_TTL_MINUTES,
        });
      } catch (mailError) {
        this.logger?.warn(
          { userId: user.id, errName: mailError instanceof Error ? mailError.name : 'MailError' },
          'Resend verification email delivery failed',
        );
      }
    }

    return {
      message: 'If the account is pending verification, a new verification email has been sent.',
    };
  }

  async login(dto: LoginDto, meta: RequestMetadata) {
    const email = normalizeEmail(dto.email);
    const user = await this.repo.findUserByEmail(email);

    if (!user || user.deletedAt !== null) {
      await this.repo.recordAudit({
        action: 'auth.login_failed',
        resourceType: 'user',
        ip: meta.ip,
        metadataJson: { reason: 'not_found' },
      });
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const passwordValid = await verifyPassword(user.passwordHash, dto.password);
    if (!passwordValid) {
      await this.repo.recordAudit({
        actorUserId: user.id,
        action: 'auth.login_failed',
        resourceType: 'user',
        resourceId: user.id,
        ip: meta.ip,
        metadataJson: { reason: 'bad_password' },
      });
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    if (user.status === UserStatus.PENDING_VERIFICATION) {
      throw new ForbiddenError('Email verification required before login', 'EMAIL_NOT_VERIFIED');
    }

    if (user.status !== UserStatus.ACTIVE) {
      throw new ForbiddenError('Account is disabled or suspended', 'ACCOUNT_DISABLED');
    }

    const memberships = await this.repo.findActiveMemberships(user.id);
    const activeTenantId = memberships.length === 1 ? memberships[0]!.tenantId : null;

    const familyId = randomUUID();
    const rawRefreshToken = generateOpaqueToken(48);
    const refreshExpiresAt = new Date(
      Date.now() + this.env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60_000,
    );

    const session = await this.repo.createSession({
      userId: user.id,
      activeTenantId,
      familyId,
      refreshTokenHash: hashToken(rawRefreshToken),
      expiresAt: refreshExpiresAt,
      userAgent: meta.userAgent,
      ip: meta.ip,
    });

    const accessToken = signAccessToken(
      {
        sub: user.id,
        sid: session.id,
        tid: activeTenantId,
        pa: user.isPlatformAdmin,
      },
      this.env.ACCESS_TOKEN_SECRET,
      this.env.ACCESS_TOKEN_TTL_SECONDS,
    );

    const csrfToken = generateOpaqueToken(24);

    await this.repo.recordAudit({
      tenantId: activeTenantId,
      actorUserId: user.id,
      action: 'auth.login',
      resourceType: 'session',
      resourceId: session.id,
      ip: meta.ip,
    });

    return {
      tokens: {
        accessToken,
        refreshToken: rawRefreshToken,
        csrfToken,
        sessionId: session.id,
        activeTenantId,
      } satisfies SessionIssueResult,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        status: user.status,
        isPlatformAdmin: user.isPlatformAdmin,
        activeTenantId,
      },
    };
  }

  async refresh(rawRefreshToken: string, meta: RequestMetadata): Promise<SessionIssueResult> {
    const existing = await this.repo.findSessionByRefreshHash(hashToken(rawRefreshToken));
    if (!existing) {
      throw new UnauthorizedError('Invalid refresh token', 'SESSION_INVALID');
    }

    // Reuse detection: if an already-rotated or revoked refresh token is presented,
    // revoke the entire token family immediately.
    if (existing.revokedAt !== null || existing.replacedBySessionId !== null) {
      await this.repo.revokeSessionFamily(existing.familyId);
      await this.repo.recordAudit({
        tenantId: existing.activeTenantId,
        actorUserId: existing.userId,
        action: 'auth.refresh_reuse_detected',
        resourceType: 'session',
        resourceId: existing.id,
        ip: meta.ip,
        metadataJson: { familyId: existing.familyId },
      });
      throw new UnauthorizedError(
        'Refresh token reuse detected; session family revoked',
        'TOKEN_REUSE_DETECTED',
      );
    }

    if (existing.expiresAt <= new Date()) {
      await this.repo.revokeSessionById(existing.id, existing.userId);
      throw new UnauthorizedError('Refresh session expired', 'SESSION_EXPIRED');
    }

    if (existing.user.deletedAt !== null || existing.user.status !== UserStatus.ACTIVE) {
      await this.repo.revokeSessionFamily(existing.familyId);
      throw new UnauthorizedError('Account is not active', 'ACCOUNT_INACTIVE');
    }

    const nextRefreshToken = generateOpaqueToken(48);
    const refreshExpiresAt = new Date(
      Date.now() + this.env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60_000,
    );

    let nextSession: Awaited<ReturnType<AuthRepository['rotateSession']>>;
    try {
      nextSession = await this.repo.rotateSession(existing.id, {
        userId: existing.userId,
        activeTenantId: existing.activeTenantId,
        familyId: existing.familyId,
        refreshTokenHash: hashToken(nextRefreshToken),
        expiresAt: refreshExpiresAt,
        userAgent: meta.userAgent,
        ip: meta.ip,
      });
    } catch (error) {
      if (error instanceof RefreshRotationConflictError) {
        // Concurrent refresh race lost: treat as token reuse & revoke family to preserve strict replay protection.
        await this.repo.revokeSessionFamily(existing.familyId);
        await this.repo.recordAudit({
          tenantId: existing.activeTenantId,
          actorUserId: existing.userId,
          action: 'auth.refresh_reuse_detected',
          resourceType: 'session',
          resourceId: existing.id,
          ip: meta.ip,
          metadataJson: { familyId: existing.familyId, concurrentRace: true },
        });
        throw new UnauthorizedError(
          'Refresh token reuse detected; session family revoked',
          'TOKEN_REUSE_DETECTED',
        );
      }
      throw error;
    }

    const accessToken = signAccessToken(
      {
        sub: existing.userId,
        sid: nextSession.id,
        tid: existing.activeTenantId,
        pa: existing.user.isPlatformAdmin,
      },
      this.env.ACCESS_TOKEN_SECRET,
      this.env.ACCESS_TOKEN_TTL_SECONDS,
    );

    return {
      accessToken,
      refreshToken: nextRefreshToken,
      csrfToken: generateOpaqueToken(24),
      sessionId: nextSession.id,
      activeTenantId: existing.activeTenantId,
    };
  }

  async logout(sessionId: string, userId: string, meta: RequestMetadata): Promise<void> {
    await this.repo.revokeSessionById(sessionId, userId);
    await this.repo.recordAudit({
      actorUserId: userId,
      action: 'auth.logout',
      resourceType: 'session',
      resourceId: sessionId,
      ip: meta.ip,
    });
  }

  async logoutAll(userId: string, meta: RequestMetadata): Promise<void> {
    await this.repo.revokeAllUserSessions(userId);
    await this.repo.recordAudit({
      actorUserId: userId,
      action: 'auth.logout_all',
      resourceType: 'user',
      resourceId: userId,
      ip: meta.ip,
    });
  }

  async listSessions(userId: string, currentSessionId: string) {
    const sessions = await this.repo.listUserSessions(userId);
    return sessions.map((s) => ({
      ...s,
      isCurrent: s.id === currentSessionId,
    }));
  }

  async revokeSession(sessionId: string, userId: string, meta: RequestMetadata): Promise<void> {
    const result = await this.repo.revokeSessionById(sessionId, userId);
    if (result.count === 0) {
      throw new NotFoundError('Session not found');
    }
    await this.repo.recordAudit({
      actorUserId: userId,
      action: 'auth.session_revoked',
      resourceType: 'session',
      resourceId: sessionId,
      ip: meta.ip,
    });
  }

  async forgotPassword(rawEmail: string, meta: RequestMetadata) {
    const email = normalizeEmail(rawEmail);
    const user = await this.repo.findUserByEmail(email);

    if (user && user.deletedAt === null && user.status === UserStatus.ACTIVE) {
      const rawToken = generateOpaqueToken(32);
      const expiresAt = new Date(Date.now() + this.env.PASSWORD_RESET_TTL_MINUTES * 60_000);

      await this.repo.createAuthToken({
        userId: user.id,
        type: AuthTokenType.PASSWORD_RESET,
        tokenHash: hashToken(rawToken),
        expiresAt,
      });

      try {
        await this.mail.sendPasswordResetEmail({
          to: user.email,
          name: user.name,
          token: rawToken,
          expiresInMinutes: this.env.PASSWORD_RESET_TTL_MINUTES,
        });
      } catch (mailError) {
        this.logger?.warn(
          { userId: user.id, errName: mailError instanceof Error ? mailError.name : 'MailError' },
          'Password reset email delivery failed',
        );
      }

      await this.repo.recordAudit({
        actorUserId: user.id,
        action: 'auth.password_reset_requested',
        resourceType: 'user',
        resourceId: user.id,
        ip: meta.ip,
      });
    }

    return {
      message: 'If an account with that email exists, password reset instructions have been sent.',
    };
  }

  async resetPassword(dto: ResetPasswordDto, meta: RequestMetadata) {
    const passwordHash = await hashPassword(dto.password);
    const userId = await this.repo.consumePasswordResetToken(hashToken(dto.token), passwordHash);

    if (!userId) {
      throw new ValidationError('Invalid or expired password reset token');
    }

    await this.repo.recordAudit({
      actorUserId: userId,
      action: 'auth.password_reset_completed',
      resourceType: 'user',
      resourceId: userId,
      ip: meta.ip,
    });

    return { message: 'Password has been reset successfully.' };
  }

  async changePassword(
    userId: string,
    sessionId: string,
    dto: ChangePasswordDto,
    meta: RequestMetadata,
  ) {
    const user = await this.repo.findUserWithPasswordById(userId);
    if (!user || user.deletedAt !== null || user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedError('Account is not active');
    }

    const valid = await verifyPassword(user.passwordHash, dto.currentPassword);
    if (!valid) {
      throw new UnauthorizedError('Current password is incorrect', 'INVALID_CREDENTIALS');
    }

    const newHash = await hashPassword(dto.newPassword);
    await this.repo.updateUserPasswordAndRevokeOthers(userId, sessionId, newHash);

    await this.repo.recordAudit({
      actorUserId: userId,
      action: 'auth.password_changed',
      resourceType: 'user',
      resourceId: userId,
      ip: meta.ip,
    });

    return { message: 'Password updated successfully.' };
  }

  async getProfile(userId: string, activeTenantId: string | null) {
    const user = await this.repo.findUserById(userId);
    if (!user || user.deletedAt !== null) {
      throw new NotFoundError('User not found');
    }

    const memberships = await this.repo.findActiveMemberships(userId);
    const activeMembership = activeTenantId
      ? memberships.find((m) => m.tenant.id === activeTenantId)
      : undefined;
    const activeTenantPermissions = activeMembership
      ? activeMembership.role.permissions.map((rp) => rp.permission.key)
      : [];

    return {
      id: user.id,
      email: user.email,
      name: user.name,
      status: user.status,
      isPlatformAdmin: user.isPlatformAdmin,
      emailVerifiedAt: user.emailVerifiedAt,
      createdAt: user.createdAt,
      activeTenantId,
      activeTenantRoleName: activeMembership?.role.name ?? null,
      activeTenantPermissions,
      memberships: memberships.map((m) => ({
        membershipId: m.id,
        tenantId: m.tenant.id,
        tenantName: m.tenant.name,
        tenantSlug: m.tenant.slug,
        roleId: m.role.id,
        roleName: m.role.name,
      })),
    };
  }
}
