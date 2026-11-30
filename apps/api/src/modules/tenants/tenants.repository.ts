import {
  type DatabaseService,
  MembershipStatus,
  type PrismaClient,
  TenantStatus,
} from '@whatsapp-saas/database';

export class TenantsRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly db?: DatabaseService,
  ) {}

  findUserMemberships(userId: string) {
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
          tenant: {
            select: { id: true, name: true, slug: true, timezone: true, status: true },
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
        orderBy: { createdAt: 'asc' },
      });

    return this.db ? this.db.withUserContext(userId, (tx) => query(tx)) : query(this.prisma);
  }

  findAuthorizedMembership(userId: string, tenantId: string) {
    const query = (client: Pick<PrismaClient, 'tenantMembership'>) =>
      client.tenantMembership.findUnique({
        where: {
          tenantId_userId: { tenantId, userId },
        },
        include: {
          tenant: {
            select: { id: true, name: true, slug: true, status: true, deletedAt: true },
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
      });

    return this.db
      ? this.db.withTenantAndUserContext(tenantId, userId, (tx) => query(tx))
      : query(this.prisma);
  }

  updateSessionActiveTenant(sessionId: string, activeTenantId: string) {
    return this.prisma.session.update({
      where: { id: sessionId },
      data: { activeTenantId, lastActivityAt: new Date() },
    });
  }

  findRoleWithPermissions(roleId: string, tenantId?: string) {
    const query = (client: Pick<PrismaClient, 'role'>) =>
      client.role.findUnique({
        where: { id: roleId },
        include: {
          permissions: {
            include: {
              permission: { select: { key: true } },
            },
          },
        },
      });

    if (this.db && tenantId) {
      return this.db.withTenantContext(tenantId, (tx) => query(tx));
    }
    return query(this.prisma);
  }

  recordAudit(data: {
    tenantId?: string | null;
    actorUserId?: string | null;
    action: string;
    resourceType: string;
    resourceId?: string;
    ip?: string;
  }) {
    const write = (client: Pick<PrismaClient, 'auditLog'>) =>
      client.auditLog.create({
        data: {
          tenantId: data.tenantId ?? null,
          actorUserId: data.actorUserId ?? null,
          action: data.action,
          resourceType: data.resourceType,
          resourceId: data.resourceId,
          ip: data.ip,
        },
      });

    if (this.db && data.tenantId && data.actorUserId) {
      return this.db.withTenantAndUserContext(data.tenantId, data.actorUserId, (tx) => write(tx));
    }
    if (this.db && data.tenantId) {
      return this.db.withTenantContext(data.tenantId, (tx) => write(tx));
    }
    if (this.db && data.actorUserId) {
      return this.db.withUserContext(data.actorUserId, (tx) => write(tx));
    }
    return write(this.prisma);
  }
}
