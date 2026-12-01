import { z } from 'zod';
import type {
  DatabaseService,
  MembershipStatus,
  Prisma,
  TenantStatus,
} from '@whatsapp-saas/database';
import { ConflictError, ForbiddenError, NotFoundError } from '../../common/errors/app-error.js';
import type { ListMembershipsQueryDto, ListTenantsQueryDto } from './platform-admin.schema.js';

const uuidRegexSchema = z.string().uuid();

export interface PlatformAdminOverviewDto {
  metrics: {
    totalTenants: number;
    activeTenants: number;
    suspendedTenants: number;
    totalUsers: number;
  };
  recentTenants: Array<{
    id: string;
    name: string;
    slug: string;
    status: TenantStatus;
    timezone: string;
    plan: { id: string; code: string; name: string } | null;
    createdAt: string;
    updatedAt: string;
  }>;
}

export interface PlatformTenantSummaryDto {
  id: string;
  name: string;
  slug: string;
  status: TenantStatus;
  timezone: string;
  plan: { id: string; code: string; name: string } | null;
  membershipCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface PaginatedResult<T> {
  items: T[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
}

export interface PlatformTenantDetailDto extends PlatformTenantSummaryDto {
  deletedAt: string | null;
  membershipStats: {
    total: number;
    active: number;
    suspended: number;
    invited: number;
  };
  subscription: {
    id: string;
    status: string;
    provider: string;
    periodStart: string;
    periodEnd: string;
    plan: {
      code: string;
      name: string;
      priceCents: number;
      currency: string;
    };
  } | null;
  usageSummary: Array<{
    metric: string;
    quantity: number;
    periodStart: string;
  }>;
}

export interface PlatformTenantMembershipDto {
  id: string;
  tenantId: string;
  status: MembershipStatus;
  createdAt: string;
  updatedAt: string;
  user: {
    id: string;
    email: string;
    name: string;
    status: string;
    isPlatformAdmin: boolean;
  };
  role: {
    id: string;
    name: string;
    isSystem: boolean;
  };
}

export class PlatformAdminRepository {
  constructor(private readonly platformAdminDb: DatabaseService) {}

  private async lockTenantForUpdate(tx: Prisma.TransactionClient, tenantId: string): Promise<void> {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "tenants" WHERE id = ${tenantId}::uuid FOR UPDATE
    `;
    if (locked.length === 0) {
      throw new NotFoundError('Tenant not found');
    }
  }

  private async assertNotFinalActiveOwner(
    tx: Prisma.TransactionClient,
    tenantId: string,
    membershipId: string,
    roleName: string,
    currentStatus: MembershipStatus,
    actionVerb: 'suspend' | 'remove',
  ): Promise<void> {
    if (currentStatus !== 'ACTIVE' || roleName !== 'Tenant Owner') {
      return;
    }
    const otherActiveOwners = await tx.tenantMembership.count({
      where: {
        tenantId,
        status: 'ACTIVE',
        id: { not: membershipId },
        role: { name: 'Tenant Owner' },
      },
    });
    if (otherActiveOwners === 0) {
      throw new ConflictError(
        `Cannot ${actionVerb} the final active Tenant Owner of a tenant`,
        'LAST_TENANT_OWNER_PROTECTED',
      );
    }
  }

  async getOverviewMetrics(): Promise<PlatformAdminOverviewDto> {
    const client = this.platformAdminDb.client;
    const [totalTenants, activeTenants, suspendedTenants, totalUsers, recentTenants] =
      await Promise.all([
        client.tenant.count(),
        client.tenant.count({ where: { status: 'ACTIVE' } }),
        client.tenant.count({ where: { status: 'SUSPENDED' } }),
        client.user.count({ where: { status: { not: 'DELETED' } } }),
        client.tenant.findMany({
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          take: 5,
          select: {
            id: true,
            name: true,
            slug: true,
            status: true,
            timezone: true,
            createdAt: true,
            updatedAt: true,
            plan: {
              select: { id: true, code: true, name: true },
            },
          },
        }),
      ]);

    return {
      metrics: {
        totalTenants,
        activeTenants,
        suspendedTenants,
        totalUsers,
      },
      recentTenants: recentTenants.map((tenant) => ({
        id: tenant.id,
        name: tenant.name,
        slug: tenant.slug,
        status: tenant.status,
        timezone: tenant.timezone,
        plan: tenant.plan,
        createdAt: tenant.createdAt.toISOString(),
        updatedAt: tenant.updatedAt.toISOString(),
      })),
    };
  }

  async listTenants(
    query: ListTenantsQueryDto,
  ): Promise<PaginatedResult<PlatformTenantSummaryDto>> {
    const client = this.platformAdminDb.client;
    const where: Prisma.TenantWhereInput = {};

    if (query.status) {
      where.status = query.status;
    }

    if (query.search && query.search.length > 0) {
      const search = query.search;
      if (uuidRegexSchema.safeParse(search).success) {
        where.OR = [
          { id: search },
          { name: { contains: search, mode: 'insensitive' } },
          { slug: { contains: search, mode: 'insensitive' } },
        ];
      } else {
        where.OR = [
          { name: { contains: search, mode: 'insensitive' } },
          { slug: { contains: search, mode: 'insensitive' } },
        ];
      }
    }

    const orderBy: Prisma.TenantOrderByWithRelationInput[] = [
      { [query.sortBy]: query.sortOrder },
      { id: 'asc' },
    ];
    const skip = (query.page - 1) * query.pageSize;

    const [totalItems, tenants] = await Promise.all([
      client.tenant.count({ where }),
      client.tenant.findMany({
        where,
        orderBy,
        skip,
        take: query.pageSize,
        select: {
          id: true,
          name: true,
          slug: true,
          status: true,
          timezone: true,
          createdAt: true,
          updatedAt: true,
          plan: {
            select: { id: true, code: true, name: true },
          },
          _count: {
            select: { memberships: true },
          },
        },
      }),
    ]);

    return {
      items: tenants.map((tenant) => ({
        id: tenant.id,
        name: tenant.name,
        slug: tenant.slug,
        status: tenant.status,
        timezone: tenant.timezone,
        plan: tenant.plan,
        membershipCount: tenant._count.memberships,
        createdAt: tenant.createdAt.toISOString(),
        updatedAt: tenant.updatedAt.toISOString(),
      })),
      pagination: {
        page: query.page,
        pageSize: query.pageSize,
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / query.pageSize)),
      },
    };
  }

  async getTenantDetails(tenantId: string): Promise<PlatformTenantDetailDto> {
    const client = this.platformAdminDb.client;
    const [tenant, activeCount, suspendedCount, invitedCount] = await Promise.all([
      client.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          name: true,
          slug: true,
          status: true,
          timezone: true,
          createdAt: true,
          updatedAt: true,
          deletedAt: true,
          plan: {
            select: { id: true, code: true, name: true },
          },
          _count: {
            select: { memberships: true },
          },
        },
      }),
      client.tenantMembership.count({ where: { tenantId, status: 'ACTIVE' } }),
      client.tenantMembership.count({ where: { tenantId, status: 'SUSPENDED' } }),
      client.tenantMembership.count({ where: { tenantId, status: 'INVITED' } }),
    ]);

    if (!tenant) {
      throw new NotFoundError('Tenant not found');
    }

    // Tenant business tables (subscriptions, usage_records) remain protected by tenant_isolation_policy.
    // Query within an explicit tenant context on platformAdminDb to read safe summary metadata.
    const { subscription, usageRecords } = await this.platformAdminDb.withTenantContext(
      tenantId,
      async (tx) => {
        const [sub, usage] = await Promise.all([
          tx.subscription.findFirst({
            where: { tenantId },
            orderBy: [{ createdAt: 'desc' }],
            select: {
              id: true,
              status: true,
              provider: true,
              periodStart: true,
              periodEnd: true,
              plan: {
                select: {
                  code: true,
                  name: true,
                  priceCents: true,
                  currency: true,
                },
              },
            },
          }),
          tx.usageRecord.findMany({
            where: { tenantId },
            orderBy: [{ periodStart: 'desc' }, { id: 'asc' }],
            take: 5,
            select: {
              metric: true,
              quantity: true,
              periodStart: true,
            },
          }),
        ]);
        return { subscription: sub, usageRecords: usage };
      },
    );

    return {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      status: tenant.status,
      timezone: tenant.timezone,
      plan: tenant.plan,
      membershipCount: tenant._count.memberships,
      createdAt: tenant.createdAt.toISOString(),
      updatedAt: tenant.updatedAt.toISOString(),
      deletedAt: tenant.deletedAt ? tenant.deletedAt.toISOString() : null,
      membershipStats: {
        total: tenant._count.memberships,
        active: activeCount,
        suspended: suspendedCount,
        invited: invitedCount,
      },
      subscription: subscription
        ? {
            id: subscription.id,
            status: subscription.status,
            provider: subscription.provider,
            periodStart: subscription.periodStart.toISOString(),
            periodEnd: subscription.periodEnd.toISOString(),
            plan: subscription.plan,
          }
        : null,
      usageSummary: usageRecords.map((record) => ({
        metric: record.metric,
        quantity: record.quantity,
        periodStart: record.periodStart.toISOString(),
      })),
    };
  }

  async updateTenantStatus(
    tenantId: string,
    targetStatus: 'ACTIVE' | 'SUSPENDED',
    actorUserId: string,
    reason: string,
    ip?: string,
  ): Promise<PlatformTenantSummaryDto> {
    return this.platformAdminDb.client.$transaction(async (tx) => {
      await this.lockTenantForUpdate(tx, tenantId);

      const existing = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: {
          id: true,
          status: true,
          name: true,
          slug: true,
        },
      });

      if (!existing) {
        throw new NotFoundError('Tenant not found');
      }

      if (existing.status === 'DELETED') {
        throw new ConflictError(
          'Deleted tenants cannot transition lifecycle status',
          'INVALID_TENANT_TRANSITION',
        );
      }

      if (existing.status === targetStatus) {
        throw new ConflictError(`Tenant is already ${targetStatus}`, 'INVALID_TENANT_TRANSITION');
      }

      const updated = await tx.tenant.updateMany({
        where: {
          id: tenantId,
          status: existing.status,
        },
        data: {
          status: targetStatus,
        },
      });

      if (updated.count !== 1) {
        throw new ConflictError(
          'Tenant status changed concurrently; please retry',
          'CONCURRENT_TRANSITION',
        );
      }

      const refreshed = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: {
          id: true,
          name: true,
          slug: true,
          status: true,
          timezone: true,
          createdAt: true,
          updatedAt: true,
          plan: {
            select: { id: true, code: true, name: true },
          },
          _count: {
            select: { memberships: true },
          },
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          action:
            targetStatus === 'SUSPENDED'
              ? 'platform_admin.tenant.suspended'
              : 'platform_admin.tenant.activated',
          resourceType: 'tenant',
          resourceId: tenantId,
          ip: ip ?? null,
          metadataJson: {
            previousStatus: existing.status,
            newStatus: targetStatus,
            reason,
          },
        },
      });

      return {
        id: refreshed.id,
        name: refreshed.name,
        slug: refreshed.slug,
        status: refreshed.status,
        timezone: refreshed.timezone,
        plan: refreshed.plan,
        membershipCount: refreshed._count.memberships,
        createdAt: refreshed.createdAt.toISOString(),
        updatedAt: refreshed.updatedAt.toISOString(),
      };
    });
  }

  async listTenantMemberships(
    tenantId: string,
    query: ListMembershipsQueryDto,
  ): Promise<PaginatedResult<PlatformTenantMembershipDto>> {
    const client = this.platformAdminDb.client;
    const tenantExists = await client.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true },
    });

    if (!tenantExists) {
      throw new NotFoundError('Tenant not found');
    }

    const where: Prisma.TenantMembershipWhereInput = {
      tenantId,
      ...(query.status ? { status: query.status } : {}),
    };
    const skip = (query.page - 1) * query.pageSize;

    const [totalItems, memberships] = await Promise.all([
      client.tenantMembership.count({ where }),
      client.tenantMembership.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip,
        take: query.pageSize,
        select: {
          id: true,
          tenantId: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          user: {
            select: {
              id: true,
              email: true,
              name: true,
              status: true,
              isPlatformAdmin: true,
            },
          },
          role: {
            select: {
              id: true,
              name: true,
              isSystem: true,
            },
          },
        },
      }),
    ]);

    return {
      items: memberships.map((membership) => ({
        id: membership.id,
        tenantId: membership.tenantId,
        status: membership.status,
        createdAt: membership.createdAt.toISOString(),
        updatedAt: membership.updatedAt.toISOString(),
        user: membership.user,
        role: membership.role,
      })),
      pagination: {
        page: query.page,
        pageSize: query.pageSize,
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / query.pageSize)),
      },
    };
  }

  async updateMembershipStatus(
    tenantId: string,
    membershipId: string,
    targetStatus: 'ACTIVE' | 'SUSPENDED',
    actorUserId: string,
    reason: string,
    ip?: string,
  ): Promise<PlatformTenantMembershipDto> {
    return this.platformAdminDb.client.$transaction(async (tx) => {
      await this.lockTenantForUpdate(tx, tenantId);

      const existing = await tx.tenantMembership.findFirst({
        where: { id: membershipId, tenantId },
        select: {
          id: true,
          tenantId: true,
          userId: true,
          status: true,
          role: {
            select: { id: true, name: true, isSystem: true },
          },
          user: {
            select: {
              id: true,
              email: true,
              name: true,
              status: true,
              isPlatformAdmin: true,
            },
          },
        },
      });

      if (!existing) {
        throw new NotFoundError('Tenant membership not found');
      }

      if (existing.userId === actorUserId) {
        throw new ForbiddenError(
          'Platform administrators cannot modify their own tenant membership status',
          'SELF_PRIVILEGE_MODIFICATION_FORBIDDEN',
        );
      }

      if (existing.status === targetStatus) {
        throw new ConflictError(
          `Membership is already ${targetStatus}`,
          'INVALID_MEMBERSHIP_TRANSITION',
        );
      }

      if (targetStatus === 'SUSPENDED') {
        await this.assertNotFinalActiveOwner(
          tx,
          tenantId,
          membershipId,
          existing.role.name,
          existing.status,
          'suspend',
        );
      }

      const updated = await tx.tenantMembership.updateMany({
        where: {
          id: membershipId,
          tenantId,
          status: existing.status,
        },
        data: {
          status: targetStatus,
        },
      });

      if (updated.count !== 1) {
        throw new ConflictError(
          'Membership status changed concurrently; please retry',
          'CONCURRENT_TRANSITION',
        );
      }

      const refreshed = await tx.tenantMembership.findUniqueOrThrow({
        where: { id: membershipId },
        select: {
          id: true,
          tenantId: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          user: {
            select: {
              id: true,
              email: true,
              name: true,
              status: true,
              isPlatformAdmin: true,
            },
          },
          role: {
            select: {
              id: true,
              name: true,
              isSystem: true,
            },
          },
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          action:
            targetStatus === 'SUSPENDED'
              ? 'platform_admin.membership.suspended'
              : 'platform_admin.membership.activated',
          resourceType: 'tenant_membership',
          resourceId: membershipId,
          ip: ip ?? null,
          metadataJson: {
            targetUserId: existing.userId,
            roleName: existing.role.name,
            previousStatus: existing.status,
            newStatus: targetStatus,
            reason,
          },
        },
      });

      return {
        id: refreshed.id,
        tenantId: refreshed.tenantId,
        status: refreshed.status,
        createdAt: refreshed.createdAt.toISOString(),
        updatedAt: refreshed.updatedAt.toISOString(),
        user: refreshed.user,
        role: refreshed.role,
      };
    });
  }

  async removeMembership(
    tenantId: string,
    membershipId: string,
    actorUserId: string,
    reason: string,
    ip?: string,
  ): Promise<{ removed: true; membershipId: string; tenantId: string }> {
    return this.platformAdminDb.client.$transaction(async (tx) => {
      await this.lockTenantForUpdate(tx, tenantId);

      const existing = await tx.tenantMembership.findFirst({
        where: { id: membershipId, tenantId },
        select: {
          id: true,
          tenantId: true,
          userId: true,
          status: true,
          role: {
            select: { id: true, name: true },
          },
        },
      });

      if (!existing) {
        throw new NotFoundError('Tenant membership not found');
      }

      if (existing.userId === actorUserId) {
        throw new ForbiddenError(
          'Platform administrators cannot remove their own tenant membership',
          'SELF_PRIVILEGE_MODIFICATION_FORBIDDEN',
        );
      }

      await this.assertNotFinalActiveOwner(
        tx,
        tenantId,
        membershipId,
        existing.role.name,
        existing.status,
        'remove',
      );

      const deleted = await tx.tenantMembership.deleteMany({
        where: {
          id: membershipId,
          tenantId,
        },
      });

      if (deleted.count !== 1) {
        throw new ConflictError(
          'Membership changed concurrently; please retry',
          'CONCURRENT_TRANSITION',
        );
      }

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          action: 'platform_admin.membership.removed',
          resourceType: 'tenant_membership',
          resourceId: membershipId,
          ip: ip ?? null,
          metadataJson: {
            targetUserId: existing.userId,
            roleName: existing.role.name,
            previousStatus: existing.status,
            reason,
          },
        },
      });

      return {
        removed: true,
        membershipId,
        tenantId,
      };
    });
  }
}
