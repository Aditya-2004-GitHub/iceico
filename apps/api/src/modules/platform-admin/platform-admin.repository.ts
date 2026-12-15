import { z } from 'zod';
import {
  AuthTokenType,
  type DatabaseService,
  type MembershipStatus,
  type Prisma,
  type TenantStatus,
  type UserStatus,
  type WabaStatus,
} from '@whatsapp-saas/database';
import { ConflictError, ForbiddenError, NotFoundError } from '../../common/errors/app-error.js';
import {
  generateOpaqueToken,
  hashPassword,
  hashToken,
  normalizeEmail,
} from '../auth/auth.crypto.js';
import type {
  AddTenantOwnerDto,
  CreateTenantDto,
  ListMembershipsQueryDto,
  ListTenantsQueryDto,
  TransferOwnershipDto,
} from './platform-admin.schema.js';

const uuidRegexSchema = z.string().uuid();

export interface TenantMemberPreviewDto {
  id: string;
  name: string;
  email: string;
  roleName: string;
  status: MembershipStatus;
}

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
    members: TenantMemberPreviewDto[];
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
  members: TenantMemberPreviewDto[];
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

export interface TenantOwnerSummaryDto {
  membershipId: string;
  userId: string;
  name: string;
  email: string;
  accountStatus: UserStatus;
  membershipStatus: MembershipStatus;
  userCreatedAt: string;
  membershipCreatedAt: string;
}

export interface WhatsappConnectionSummaryDto {
  status: WabaStatus;
  displayName: string;
  metaWabaId: string;
  phoneNumbersCount: number;
  primaryPhoneNumber: string | null;
}

export interface PlatformTenantDetailDto extends PlatformTenantSummaryDto {
  deletedAt: string | null;
  owners: TenantOwnerSummaryDto[];
  whatsappConnection: WhatsappConnectionSummaryDto | null;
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

const tenantMemberPreviewSelect = {
  take: 5,
  orderBy: [{ createdAt: 'asc' as const }],
  select: {
    status: true,
    role: { select: { name: true } },
    user: { select: { id: true, name: true, email: true } },
  },
};

function mapTenantMembers(
  memberships: Array<{
    status: MembershipStatus;
    role: { name: string };
    user: { id: string; name: string; email: string };
  }>,
): TenantMemberPreviewDto[] {
  return [...memberships]
    .sort((a, b) => {
      const aOwner = a.role.name === 'Tenant Owner' ? 0 : 1;
      const bOwner = b.role.name === 'Tenant Owner' ? 0 : 1;
      return aOwner - bOwner;
    })
    .map((m) => ({
      id: m.user.id,
      name: m.user.name,
      email: m.user.email,
      roleName: m.role.name,
      status: m.status,
    }));
}

export class PlatformAdminRepository {
  constructor(
    private readonly platformAdminDb: DatabaseService,
    private readonly appDb?: DatabaseService,
  ) {}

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
            memberships: tenantMemberPreviewSelect,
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
        members: mapTenantMembers(tenant.memberships),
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
      const memberSearchFilter: Prisma.TenantWhereInput = {
        memberships: {
          some: {
            user: {
              OR: [
                { email: { contains: search, mode: 'insensitive' } },
                { name: { contains: search, mode: 'insensitive' } },
              ],
            },
          },
        },
      };
      if (uuidRegexSchema.safeParse(search).success) {
        where.OR = [
          { id: search },
          { name: { contains: search, mode: 'insensitive' } },
          { slug: { contains: search, mode: 'insensitive' } },
          memberSearchFilter,
        ];
      } else {
        where.OR = [
          { name: { contains: search, mode: 'insensitive' } },
          { slug: { contains: search, mode: 'insensitive' } },
          memberSearchFilter,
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
          memberships: tenantMemberPreviewSelect,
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
        members: mapTenantMembers(tenant.memberships),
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
    const [tenant, activeCount, suspendedCount, invitedCount, ownerMemberships] = await Promise.all(
      [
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
            memberships: tenantMemberPreviewSelect,
            _count: {
              select: { memberships: true },
            },
          },
        }),
        client.tenantMembership.count({ where: { tenantId, status: 'ACTIVE' } }),
        client.tenantMembership.count({ where: { tenantId, status: 'SUSPENDED' } }),
        client.tenantMembership.count({ where: { tenantId, status: 'INVITED' } }),
        client.tenantMembership.findMany({
          where: { tenantId, role: { name: 'Tenant Owner' } },
          orderBy: [{ createdAt: 'asc' }],
          select: {
            id: true,
            status: true,
            createdAt: true,
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                status: true,
              },
            },
          },
        }),
      ],
    );

    if (!tenant) {
      throw new NotFoundError('Tenant not found');
    }

    // Tenant business tables (subscriptions, usage_records) remain protected by tenant_isolation_policy.
    // Query within an explicit tenant context on platformAdminDb to read safe summary metadata.
    const { subscription, usageRecords } = await this.platformAdminDb.withTenantContext(
      tenantId,
      async (tx) => {
        const sub = await tx.subscription.findFirst({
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
        });
        const usage = await tx.usageRecord.findMany({
          where: { tenantId },
          orderBy: [{ periodStart: 'desc' }, { id: 'asc' }],
          take: 5,
          select: {
            metric: true,
            quantity: true,
            periodStart: true,
          },
        });
        return { subscription: sub, usageRecords: usage };
      },
    );

    let whatsappAccount: {
      status: WabaStatus;
      displayName: string;
      metaWabaId: string;
      phoneNumbers: Array<{ displayPhoneNumber: string }>;
    } | null;
    try {
      whatsappAccount = await this.platformAdminDb.withTenantContext(tenantId, async (tx) =>
        tx.whatsappBusinessAccount.findFirst({
          where: { tenantId },
          orderBy: [{ createdAt: 'desc' }],
          select: {
            status: true,
            displayName: true,
            metaWabaId: true,
            phoneNumbers: {
              orderBy: [{ createdAt: 'asc' }],
              select: { displayPhoneNumber: true },
            },
          },
        }),
      );
    } catch {
      // platform_admin_user has least-privilege PostgreSQL grants and may not have SELECT on whatsapp_business_accounts.
      whatsappAccount = null;
    }

    const owners: TenantOwnerSummaryDto[] = [...ownerMemberships]
      .sort((a, b) => (a.status === 'ACTIVE' ? 0 : 1) - (b.status === 'ACTIVE' ? 0 : 1))
      .map((m) => ({
        membershipId: m.id,
        userId: m.user.id,
        name: m.user.name,
        email: m.user.email,
        accountStatus: m.user.status,
        membershipStatus: m.status,
        userCreatedAt: m.createdAt.toISOString(),
        membershipCreatedAt: m.createdAt.toISOString(),
      }));

    return {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      status: tenant.status,
      timezone: tenant.timezone,
      plan: tenant.plan,
      membershipCount: tenant._count.memberships,
      members: mapTenantMembers(tenant.memberships),
      owners,
      whatsappConnection: whatsappAccount
        ? {
            status: whatsappAccount.status,
            displayName: whatsappAccount.displayName,
            metaWabaId: whatsappAccount.metaWabaId,
            phoneNumbersCount: whatsappAccount.phoneNumbers.length,
            primaryPhoneNumber: whatsappAccount.phoneNumbers[0]?.displayPhoneNumber ?? null,
          }
        : null,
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
          memberships: tenantMemberPreviewSelect,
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
        members: mapTenantMembers(refreshed.memberships),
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

  private async resolveTenantRole(
    tx: Prisma.TransactionClient,
    tenantId: string,
    roleName: 'Tenant Owner' | 'Agent',
  ): Promise<{ id: string; name: string }> {
    const tenantRole = await tx.role.findFirst({
      where: { tenantId, name: roleName },
      select: { id: true, name: true },
    });
    if (tenantRole) {
      return tenantRole;
    }
    const systemRole = await tx.role.findFirst({
      where: { tenantId: null, name: roleName },
      select: { id: true, name: true },
    });
    if (!systemRole) {
      throw new NotFoundError(`System role "${roleName}" is not configured`);
    }
    return systemRole;
  }

  private runTenantWrite<T>(
    tenantId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.appDb
      ? this.appDb.withTenantContext(tenantId, fn)
      : this.platformAdminDb.client.$transaction(fn);
  }

  async createBusinessWorkspace(
    actorUserId: string,
    dto: CreateTenantDto,
    ip?: string,
  ): Promise<{
    tenant: PlatformTenantSummaryDto;
    owner: TenantOwnerSummaryDto;
    existingUserReused: boolean;
    passwordSetupRequired: boolean;
    passwordSetupToken?: string;
  }> {
    const slug = dto.slug.trim().toLowerCase();
    const ownerEmail = normalizeEmail(dto.ownerEmail);

    const prepared = await this.platformAdminDb.client.$transaction(async (tx) => {
      const existingSlug = await tx.tenant.findFirst({
        where: { slug },
        select: { id: true },
      });
      if (existingSlug) {
        throw new ConflictError('A business workspace with this slug already exists', 'SLUG_TAKEN');
      }

      const plan =
        (await tx.plan.findUnique({
          where: { code: dto.planCode },
          select: { id: true, code: true, name: true },
        })) ??
        (await tx.plan.findFirst({
          where: { active: true },
          orderBy: { priceCents: 'asc' },
          select: { id: true, code: true, name: true },
        }));
      if (!plan) {
        throw new NotFoundError('No active subscription plan available');
      }

      const ownerRole = await tx.role.findFirst({
        where: { tenantId: null, isSystem: true, name: 'Tenant Owner' },
        select: { id: true, name: true },
      });
      if (!ownerRole) {
        throw new NotFoundError('System role "Tenant Owner" not found');
      }

      const existingUser = await tx.user.findUnique({
        where: { email: ownerEmail },
        select: { id: true, name: true, email: true, status: true },
      });
      if (existingUser && existingUser.status === 'DELETED') {
        throw new ConflictError(
          'Cannot assign a deleted user account as business owner',
          'USER_DELETED',
        );
      }

      return { plan, ownerRole, existingUser };
    });

    const randomPasswordHash = prepared.existingUser
      ? null
      : await hashPassword(generateOpaqueToken(32));
    const rawSetupToken = prepared.existingUser ? undefined : generateOpaqueToken(32);

    const dbClient = this.appDb?.client ?? this.platformAdminDb.client;
    const now = new Date();
    const periodEnd = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    const tenant = await dbClient.tenant.create({
      data: {
        name: dto.businessName.trim(),
        slug,
        status: 'ACTIVE',
        planId: prepared.plan.id,
        timezone: dto.timezone.trim(),
      },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        timezone: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    const writeResult = await this.runTenantWrite(tenant.id, async (tx) => {
      await tx.subscription.create({
        data: {
          tenantId: tenant.id,
          planId: prepared.plan.id,
          provider: 'manual',
          status: 'ACTIVE',
          periodStart: now,
          periodEnd,
        },
      });

      let user = prepared.existingUser;
      const existingUserReused = Boolean(user);
      let passwordSetupRequired = false;

      if (!user) {
        user = await tx.user.create({
          data: {
            email: ownerEmail,
            name: dto.ownerName.trim(),
            passwordHash: randomPasswordHash!,
            status: 'ACTIVE',
            emailVerifiedAt: now,
          },
          select: { id: true, name: true, email: true, status: true },
        });

        await tx.authToken.create({
          data: {
            userId: user.id,
            type: AuthTokenType.PASSWORD_RESET,
            tokenHash: hashToken(rawSetupToken!),
            expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1000),
          },
        });
        passwordSetupRequired = true;
      }

      const membership = await tx.tenantMembership.create({
        data: {
          tenantId: tenant.id,
          userId: user.id,
          roleId: prepared.ownerRole.id,
          status: 'ACTIVE',
        },
        select: { id: true, status: true, createdAt: true },
      });

      return { user, membership, existingUserReused, passwordSetupRequired };
    });

    await this.platformAdminDb.client.$transaction(async (tx) => {
      await tx.auditLog.create({
        data: {
          tenantId: tenant.id,
          actorUserId,
          action: 'platform_admin.tenant.created',
          resourceType: 'tenant',
          resourceId: tenant.id,
          ip: ip ?? null,
          metadataJson: {
            businessName: tenant.name,
            slug: tenant.slug,
            planCode: prepared.plan.code,
            ownerUserId: writeResult.user.id,
            ownerEmail: writeResult.user.email,
            existingUserReused: writeResult.existingUserReused,
            passwordSetupRequired: writeResult.passwordSetupRequired,
            reason: dto.reason,
          },
        },
      });
    });

    return {
      tenant: {
        id: tenant.id,
        name: tenant.name,
        slug: tenant.slug,
        status: tenant.status,
        timezone: tenant.timezone,
        plan: {
          id: prepared.plan.id,
          code: prepared.plan.code,
          name: prepared.plan.name,
        },
        membershipCount: 1,
        members: [
          {
            id: writeResult.user.id,
            name: writeResult.user.name,
            email: writeResult.user.email,
            roleName: 'Tenant Owner',
            status: writeResult.membership.status,
          },
        ],
        createdAt: tenant.createdAt.toISOString(),
        updatedAt: tenant.updatedAt.toISOString(),
      },
      owner: {
        membershipId: writeResult.membership.id,
        userId: writeResult.user.id,
        name: writeResult.user.name,
        email: writeResult.user.email,
        accountStatus: writeResult.user.status,
        membershipStatus: writeResult.membership.status,
        userCreatedAt: writeResult.membership.createdAt.toISOString(),
        membershipCreatedAt: writeResult.membership.createdAt.toISOString(),
      },
      existingUserReused: writeResult.existingUserReused,
      passwordSetupRequired: writeResult.passwordSetupRequired,
      ...(rawSetupToken ? { passwordSetupToken: rawSetupToken } : {}),
    };
  }

  async deleteBusinessWorkspace(
    tenantId: string,
    actorUserId: string,
    reason: string,
    ip?: string,
  ): Promise<{ deleted: true; tenantId: string; businessName: string; slug: string }> {
    const existing = await this.platformAdminDb.client.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, name: true, slug: true },
    });

    if (!existing) {
      throw new NotFoundError('Business workspace not found');
    }

    await this.runTenantWrite(tenantId, async (tx) => {
      await tx.tenant.delete({
        where: { id: tenantId },
      });
    });

    await this.platformAdminDb.client.$transaction(async (tx) => {
      await tx.auditLog.create({
        data: {
          tenantId: null,
          actorUserId,
          action: 'platform_admin.tenant.deleted',
          resourceType: 'tenant',
          resourceId: tenantId,
          ip: ip ?? null,
          metadataJson: {
            businessName: existing.name,
            slug: existing.slug,
            reason,
          },
        },
      });
    });

    return {
      deleted: true,
      tenantId: existing.id,
      businessName: existing.name,
      slug: existing.slug,
    };
  }

  async addTenantOwner(
    tenantId: string,
    actorUserId: string,
    dto: AddTenantOwnerDto,
    ip?: string,
  ): Promise<{
    owner: TenantOwnerSummaryDto;
    existingUserReused: boolean;
    passwordSetupRequired: boolean;
    passwordSetupToken?: string;
  }> {
    const email = normalizeEmail(dto.email);

    const prepared = await this.platformAdminDb.client.$transaction(async (tx) => {
      await this.lockTenantForUpdate(tx, tenantId);

      const tenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { id: true, status: true },
      });
      if (!tenant) {
        throw new NotFoundError('Tenant not found');
      }
      if (tenant.status === 'DELETED') {
        throw new ConflictError(
          'Cannot add an owner to a deleted business workspace',
          'INVALID_TENANT_TRANSITION',
        );
      }

      const ownerRole = await this.resolveTenantRole(tx, tenantId, 'Tenant Owner');
      const existingUser = await tx.user.findUnique({
        where: { email },
        select: {
          id: true,
          name: true,
          email: true,
          status: true,
        },
      });
      if (existingUser && existingUser.status === 'DELETED') {
        throw new ConflictError(
          'Cannot assign a deleted user account as business owner',
          'USER_DELETED',
        );
      }

      if (existingUser) {
        const existingMembership = await tx.tenantMembership.findUnique({
          where: { tenantId_userId: { tenantId, userId: existingUser.id } },
          select: {
            id: true,
            status: true,
            role: { select: { name: true } },
          },
        });
        if (
          existingMembership &&
          existingMembership.role.name === 'Tenant Owner' &&
          existingMembership.status === 'ACTIVE'
        ) {
          throw new ConflictError(
            'This user is already an active owner of this business workspace',
            'ALREADY_TENANT_OWNER',
          );
        }
      }

      return { ownerRole, existingUser };
    });

    const randomPasswordHash = prepared.existingUser
      ? null
      : await hashPassword(generateOpaqueToken(32));
    const rawSetupToken = prepared.existingUser ? undefined : generateOpaqueToken(32);

    const writeResult = await this.runTenantWrite(tenantId, async (tx) => {
      let user = prepared.existingUser;
      const existingUserReused = Boolean(user);
      let passwordSetupRequired = false;

      if (!user) {
        user = await tx.user.create({
          data: {
            email,
            name: dto.name.trim(),
            passwordHash: randomPasswordHash!,
            status: dto.accountStatus,
            emailVerifiedAt: dto.accountStatus === 'ACTIVE' ? new Date() : null,
          },
          select: {
            id: true,
            name: true,
            email: true,
            status: true,
          },
        });

        await tx.authToken.create({
          data: {
            userId: user.id,
            type: AuthTokenType.PASSWORD_RESET,
            tokenHash: hashToken(rawSetupToken!),
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
          },
        });
        passwordSetupRequired = true;
      }

      const existingMembership = await tx.tenantMembership.findUnique({
        where: { tenantId_userId: { tenantId, userId: user.id } },
        select: {
          id: true,
          status: true,
          role: { select: { name: true } },
        },
      });

      if (
        existingMembership &&
        existingMembership.role.name === 'Tenant Owner' &&
        existingMembership.status === 'ACTIVE'
      ) {
        throw new ConflictError(
          'This user is already an active owner of this business workspace',
          'ALREADY_TENANT_OWNER',
        );
      }

      const membership = existingMembership
        ? await tx.tenantMembership.update({
            where: { id: existingMembership.id },
            data: {
              roleId: prepared.ownerRole.id,
              status: 'ACTIVE',
            },
            select: { id: true, status: true, createdAt: true },
          })
        : await tx.tenantMembership.create({
            data: {
              tenantId,
              userId: user.id,
              roleId: prepared.ownerRole.id,
              status: 'ACTIVE',
            },
            select: { id: true, status: true, createdAt: true },
          });

      return { user, membership, existingUserReused, passwordSetupRequired };
    });

    await this.platformAdminDb.client.$transaction(async (tx) => {
      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          action: 'platform_admin.owner.created',
          resourceType: 'tenant_membership',
          resourceId: writeResult.membership.id,
          ip: ip ?? null,
          metadataJson: {
            newOwnerUserId: writeResult.user.id,
            newOwnerEmail: writeResult.user.email,
            newOwnerName: writeResult.user.name,
            existingUserReused: writeResult.existingUserReused,
            passwordSetupRequired: writeResult.passwordSetupRequired,
            accountStatus: writeResult.user.status,
            mobileNumberProvided: Boolean(dto.mobileNumber?.trim()),
            reason: dto.reason,
          },
        },
      });
    });

    return {
      owner: {
        membershipId: writeResult.membership.id,
        userId: writeResult.user.id,
        name: writeResult.user.name,
        email: writeResult.user.email,
        accountStatus: writeResult.user.status,
        membershipStatus: writeResult.membership.status,
        userCreatedAt: writeResult.membership.createdAt.toISOString(),
        membershipCreatedAt: writeResult.membership.createdAt.toISOString(),
      },
      existingUserReused: writeResult.existingUserReused,
      passwordSetupRequired: writeResult.passwordSetupRequired,
      ...(rawSetupToken ? { passwordSetupToken: rawSetupToken } : {}),
    };
  }

  async transferOwnership(
    tenantId: string,
    actorUserId: string,
    dto: TransferOwnershipDto,
    ip?: string,
  ): Promise<{
    previousOwnerUserId: string;
    newOwner: TenantOwnerSummaryDto;
    previousOwnerAction: 'DEMOTE_TO_AGENT' | 'REMOVE';
  }> {
    const targetEmail = normalizeEmail(dto.toUserEmail);

    const prepared = await this.platformAdminDb.client.$transaction(async (tx) => {
      await this.lockTenantForUpdate(tx, tenantId);

      const fromMembership = await tx.tenantMembership.findFirst({
        where: { id: dto.fromMembershipId, tenantId },
        select: {
          id: true,
          userId: true,
          role: { select: { name: true } },
          user: { select: { email: true, name: true } },
        },
      });

      if (!fromMembership || fromMembership.role.name !== 'Tenant Owner') {
        throw new NotFoundError('Current owner membership not found for this business workspace');
      }

      const targetUser = await tx.user.findUnique({
        where: { email: targetEmail },
        select: {
          id: true,
          name: true,
          email: true,
          status: true,
        },
      });

      if (!targetUser || targetUser.status === 'DELETED') {
        throw new NotFoundError('Target user account not found');
      }

      if (targetUser.status === 'SUSPENDED') {
        throw new ConflictError(
          'Cannot transfer ownership to a suspended user account',
          'TARGET_USER_SUSPENDED',
        );
      }

      if (targetUser.id === fromMembership.userId) {
        throw new ConflictError(
          'New owner must be a different user from the current owner',
          'SAME_OWNER_TRANSFER',
        );
      }

      const ownerRole = await this.resolveTenantRole(tx, tenantId, 'Tenant Owner');
      const agentRole =
        dto.previousOwnerAction === 'REMOVE'
          ? null
          : await this.resolveTenantRole(tx, tenantId, 'Agent');

      return { fromMembership, targetUser, ownerRole, agentRole };
    });

    const newOwnerMembership = await this.runTenantWrite(tenantId, async (tx) => {
      const existingTargetMembership = await tx.tenantMembership.findUnique({
        where: { tenantId_userId: { tenantId, userId: prepared.targetUser.id } },
        select: { id: true },
      });

      const createdOrUpdated = existingTargetMembership
        ? await tx.tenantMembership.update({
            where: { id: existingTargetMembership.id },
            data: { roleId: prepared.ownerRole.id, status: 'ACTIVE' },
            select: { id: true, status: true, createdAt: true },
          })
        : await tx.tenantMembership.create({
            data: {
              tenantId,
              userId: prepared.targetUser.id,
              roleId: prepared.ownerRole.id,
              status: 'ACTIVE',
            },
            select: { id: true, status: true, createdAt: true },
          });

      if (dto.previousOwnerAction === 'REMOVE') {
        await tx.tenantMembership.deleteMany({
          where: { id: prepared.fromMembership.id, tenantId },
        });
      } else if (prepared.agentRole) {
        await tx.tenantMembership.update({
          where: { id: prepared.fromMembership.id },
          data: { roleId: prepared.agentRole.id },
        });
      }

      // Revoke active sessions scoped to this workspace so old owner permissions cannot persist.
      await tx.session.updateMany({
        where: {
          userId: prepared.fromMembership.userId,
          activeTenantId: tenantId,
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
      });

      return createdOrUpdated;
    });

    await this.platformAdminDb.client.$transaction(async (tx) => {
      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          action: 'platform_admin.owner.transferred',
          resourceType: 'tenant',
          resourceId: tenantId,
          ip: ip ?? null,
          metadataJson: {
            previousOwnerUserId: prepared.fromMembership.userId,
            previousOwnerEmail: prepared.fromMembership.user.email,
            newOwnerUserId: prepared.targetUser.id,
            newOwnerEmail: prepared.targetUser.email,
            previousOwnerAction: dto.previousOwnerAction,
            reason: dto.reason,
          },
        },
      });
    });

    return {
      previousOwnerUserId: prepared.fromMembership.userId,
      previousOwnerAction: dto.previousOwnerAction,
      newOwner: {
        membershipId: newOwnerMembership.id,
        userId: prepared.targetUser.id,
        name: prepared.targetUser.name,
        email: prepared.targetUser.email,
        accountStatus: prepared.targetUser.status,
        membershipStatus: newOwnerMembership.status,
        userCreatedAt: newOwnerMembership.createdAt.toISOString(),
        membershipCreatedAt: newOwnerMembership.createdAt.toISOString(),
      },
    };
  }

  async removeTenantOwner(
    tenantId: string,
    membershipId: string,
    actorUserId: string,
    reason: string,
    ip?: string,
  ): Promise<{ removed: true; membershipId: string; tenantId: string }> {
    const txResult = await this.platformAdminDb.client.$transaction(async (tx) => {
      await this.lockTenantForUpdate(tx, tenantId);

      const existing = await tx.tenantMembership.findFirst({
        where: { id: membershipId, tenantId },
        select: {
          id: true,
          tenantId: true,
          userId: true,
          status: true,
          role: { select: { id: true, name: true } },
          user: { select: { email: true } },
        },
      });

      if (!existing || existing.role.name !== 'Tenant Owner') {
        throw new NotFoundError('Owner membership not found for this business workspace');
      }

      if (existing.userId === actorUserId) {
        throw new ForbiddenError(
          'Platform administrators cannot remove their own owner membership',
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
        where: { id: membershipId, tenantId },
      });

      if (deleted.count !== 1) {
        throw new ConflictError(
          'Owner membership changed concurrently; please retry',
          'CONCURRENT_TRANSITION',
        );
      }

      // Revoke active sessions for this workspace while preserving the user account and other workspace memberships.
      if (!this.appDb) {
        await tx.session.updateMany({
          where: {
            userId: existing.userId,
            activeTenantId: tenantId,
            revokedAt: null,
          },
          data: { revokedAt: new Date() },
        });
      }

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          action: 'platform_admin.owner.removed',
          resourceType: 'tenant_membership',
          resourceId: membershipId,
          ip: ip ?? null,
          metadataJson: {
            previousOwnerUserId: existing.userId,
            previousOwnerEmail: existing.user.email,
            previousStatus: existing.status,
            reason,
          },
        },
      });

      return {
        removedUserId: existing.userId,
        response: {
          removed: true as const,
          membershipId,
          tenantId,
        },
      };
    });

    if (this.appDb) {
      await this.appDb.withTenantContext(tenantId, async (tx) => {
        await tx.session.updateMany({
          where: {
            userId: txResult.removedUserId,
            activeTenantId: tenantId,
            revokedAt: null,
          },
          data: { revokedAt: new Date() },
        });
      });
    }

    return txResult.response;
  }
}
