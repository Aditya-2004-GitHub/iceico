import {
  AuthTokenType,
  type DatabaseService,
  MembershipStatus,
  type PrismaClient,
  TenantStatus,
  UserStatus,
} from '@whatsapp-saas/database';

export class RefreshRotationConflictError extends Error {
  constructor() {
    super('Concurrent or invalid refresh token rotation');
    this.name = 'RefreshRotationConflictError';
  }
}

export class AuthRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly db?: DatabaseService,
    private readonly authAuditDb?: DatabaseService,
  ) {}

  findUserByEmail(email: string) {
    return this.prisma.user.findFirst({
      where: {
        email: { equals: email, mode: 'insensitive' },
      },
    });
  }

  findUserById(userId: string) {
    return this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        status: true,
        isPlatformAdmin: true,
        emailVerifiedAt: true,
        createdAt: true,
        deletedAt: true,
      },
    });
  }

  findUserWithPasswordById(userId: string) {
    return this.prisma.user.findUnique({
      where: { id: userId },
    });
  }

  createUser(data: { email: string; passwordHash: string; name: string }) {
    return this.prisma.user.create({
      data: {
        email: data.email,
        passwordHash: data.passwordHash,
        name: data.name,
        status: UserStatus.PENDING_VERIFICATION,
      },
      select: {
        id: true,
        email: true,
        name: true,
        status: true,
        isPlatformAdmin: true,
        createdAt: true,
      },
    });
  }

  createAuthToken(data: {
    userId: string;
    type: AuthTokenType;
    tokenHash: string;
    expiresAt: Date;
  }) {
    return this.prisma.authToken.create({ data });
  }

  /**
   * Atomically consumes an unused, unexpired EMAIL_VERIFICATION token and
   * activates the user inside a single transaction.
   * Returns the verified userId, or null if the token was invalid, expired, or already used.
   */
  async consumeEmailVerificationToken(tokenHash: string): Promise<string | null> {
    return this.prisma.$transaction(async (tx) => {
      const record = await tx.authToken.findFirst({
        where: { tokenHash, type: AuthTokenType.EMAIL_VERIFICATION },
        select: { id: true, userId: true },
      });
      if (!record) {
        return null;
      }

      const now = new Date();
      const consumed = await tx.authToken.updateMany({
        where: {
          id: record.id,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });

      if (consumed.count !== 1) {
        return null;
      }

      await tx.user.update({
        where: { id: record.userId },
        data: {
          status: UserStatus.ACTIVE,
          emailVerifiedAt: now,
        },
      });

      return record.userId;
    });
  }

  /**
   * Atomically consumes an unused, unexpired PASSWORD_RESET token, updates the
   * user's Argon2id password hash, and revokes all active sessions in one transaction.
   * Returns the userId, or null if consumption failed.
   */
  async consumePasswordResetToken(tokenHash: string, passwordHash: string): Promise<string | null> {
    return this.prisma.$transaction(async (tx) => {
      const record = await tx.authToken.findFirst({
        where: { tokenHash, type: AuthTokenType.PASSWORD_RESET },
        include: {
          user: {
            select: { id: true, status: true, deletedAt: true },
          },
        },
      });

      if (!record || record.user.deletedAt !== null || record.user.status !== UserStatus.ACTIVE) {
        return null;
      }

      const now = new Date();
      const consumed = await tx.authToken.updateMany({
        where: {
          id: record.id,
          usedAt: null,
          expiresAt: { gt: now },
        },
        data: { usedAt: now },
      });

      if (consumed.count !== 1) {
        return null;
      }

      await tx.user.update({
        where: { id: record.userId },
        data: { passwordHash },
      });

      await tx.session.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: now },
      });

      return record.userId;
    });
  }

  async updateUserPasswordAndRevokeOthers(
    userId: string,
    currentSessionId: string,
    passwordHash: string,
  ): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: { passwordHash },
      }),
      this.prisma.session.updateMany({
        where: {
          userId,
          id: { not: currentSessionId },
          revokedAt: null,
        },
        data: { revokedAt: now },
      }),
    ]);
  }

  findActiveMemberships(userId: string) {
    const query = (client: Pick<PrismaClient, 'tenantMembership'>) =>
      client.tenantMembership.findMany({
        where: {
          userId,
          status: MembershipStatus.ACTIVE,
          tenant: {
            status: TenantStatus.ACTIVE,
            deletedAt: null,
          },
        },
        include: {
          tenant: { select: { id: true, name: true, slug: true, status: true } },
          role: {
            select: {
              id: true,
              name: true,
              permissions: {
                select: {
                  permission: { select: { key: true } },
                },
              },
            },
          },
        },
      });

    return this.db ? this.db.withUserContext(userId, (tx) => query(tx)) : query(this.prisma);
  }

  createSession(data: {
    userId: string;
    activeTenantId: string | null;
    familyId: string;
    refreshTokenHash: string;
    expiresAt: Date;
    userAgent?: string;
    ip?: string;
  }) {
    return this.prisma.session.create({ data });
  }

  findSessionByRefreshHash(refreshTokenHash: string) {
    return this.prisma.session.findUnique({
      where: { refreshTokenHash },
      include: {
        user: {
          select: {
            id: true,
            status: true,
            isPlatformAdmin: true,
            deletedAt: true,
          },
        },
      },
    });
  }

  /**
   * Atomically rotates a refresh session inside a single interactive transaction.
   * Creates the replacement session, then conditionally updates the original session
   * ONLY if it is still unrevoked, unreplaced, and unexpired. If count !== 1,
   * throws RefreshRotationConflictError so the replacement session is rolled back.
   */
  async rotateSession(
    oldSessionId: string,
    nextData: {
      userId: string;
      activeTenantId: string | null;
      familyId: string;
      refreshTokenHash: string;
      expiresAt: Date;
      userAgent?: string;
      ip?: string;
    },
  ) {
    return this.prisma.$transaction(async (tx) => {
      const nextSession = await tx.session.create({ data: nextData });
      const now = new Date();

      const updated = await tx.session.updateMany({
        where: {
          id: oldSessionId,
          revokedAt: null,
          replacedBySessionId: null,
          expiresAt: { gt: now },
        },
        data: {
          revokedAt: now,
          replacedBySessionId: nextSession.id,
          lastActivityAt: now,
        },
      });

      if (updated.count !== 1) {
        throw new RefreshRotationConflictError();
      }

      return nextSession;
    });
  }

  revokeSessionById(sessionId: string, userId: string) {
    return this.prisma.session.updateMany({
      where: { id: sessionId, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  revokeSessionFamily(familyId: string) {
    return this.prisma.session.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  revokeAllUserSessions(userId: string) {
    return this.prisma.session.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  listUserSessions(userId: string) {
    return this.prisma.session.findMany({
      where: {
        userId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { lastActivityAt: 'desc' },
      select: {
        id: true,
        activeTenantId: true,
        userAgent: true,
        ip: true,
        lastActivityAt: true,
        expiresAt: true,
        createdAt: true,
      },
    });
  }

  async recordAudit(data: {
    tenantId?: string | null;
    actorUserId?: string | null;
    action: string;
    resourceType: string;
    resourceId?: string;
    ip?: string;
    metadataJson?: Record<string, string | number | boolean | null>;
  }) {
    if (!this.db) {
      return this.prisma.auditLog.create({
        data: {
          tenantId: data.tenantId ?? null,
          actorUserId: data.actorUserId ?? null,
          action: data.action,
          resourceType: data.resourceType,
          resourceId: data.resourceId,
          ip: data.ip,
          metadataJson: data.metadataJson ?? {},
        },
      });
    }

    if (data.tenantId) {
      const writeTenant = (tx: Pick<PrismaClient, 'auditLog'>) =>
        tx.auditLog.create({
          data: {
            tenantId: data.tenantId!,
            actorUserId: data.actorUserId ?? null,
            action: data.action,
            resourceType: data.resourceType,
            resourceId: data.resourceId,
            ip: data.ip,
            metadataJson: data.metadataJson ?? {},
          },
        });
      return data.actorUserId
        ? this.db.withTenantAndUserContext(data.tenantId, data.actorUserId, (tx) => writeTenant(tx))
        : this.db.withTenantContext(data.tenantId, (tx) => writeTenant(tx));
    }

    // Global/auth audits (tenant_id IS NULL) MUST use the dedicated auth_system_user
    // connection; never silently fall back to app_user.
    if (!this.authAuditDb) {
      throw new Error('authAuditDb (AUTH_DATABASE_URL) is required for global auth audit logging');
    }

    const metadataStr = JSON.stringify(data.metadataJson ?? {});
    await this.authAuditDb.client.$executeRaw`
      INSERT INTO "audit_logs" ("id", "tenant_id", "actor_user_id", "action", "resource_type", "resource_id", "ip", "metadata_json")
      VALUES (
        gen_random_uuid(),
        NULL,
        ${data.actorUserId ?? null}::uuid,
        ${data.action},
        ${data.resourceType},
        ${data.resourceId ?? null},
        ${data.ip ?? null},
        ${metadataStr}::jsonb
      )
    `;
  }
}
