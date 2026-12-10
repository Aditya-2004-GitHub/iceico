import { describe, expect, it, vi } from 'vitest';
import { parseApiEnv } from '../config/env.js';
import {
  addTenantOwnerSchema,
  listMembershipsQuerySchema,
  listTenantsQuerySchema,
  removeMembershipSchema,
  tenantIdParamSchema,
  transferOwnershipSchema,
  updateMembershipStatusSchema,
  updateTenantStatusSchema,
} from '../modules/platform-admin/platform-admin.schema.js';
import { PlatformAdminService } from '../modules/platform-admin/platform-admin.service.js';
import { PlatformAdminRepository } from '../modules/platform-admin/platform-admin.repository.js';
import { requirePlatformAdmin } from '../common/middleware/rbac.middleware.js';
import type { DatabaseService } from '@whatsapp-saas/database';

describe('Platform Admin Unit & Config Validation', () => {
  it('requires PLATFORM_ADMIN_DATABASE_URL and never falls back to DATABASE_URL', () => {
    expect(() =>
      parseApiEnv({
        NODE_ENV: 'test',
        APP_DATABASE_URL: 'postgresql://app_user:test@localhost:5433/test',
        AUTH_DATABASE_URL: 'postgresql://auth_system_user:test@localhost:5433/test',
        DATABASE_URL: 'postgresql://postgres:postgres@localhost:5433/test',
      }),
    ).toThrow('Invalid API environment configuration');
  });

  it('validates listTenantsQuerySchema defaults and bounds', () => {
    const defaults = listTenantsQuerySchema.parse({});
    expect(defaults).toEqual({
      page: 1,
      pageSize: 20,
      sortBy: 'createdAt',
      sortOrder: 'desc',
    });

    expect(() => listTenantsQuerySchema.parse({ pageSize: 101 })).toThrow();
    expect(() => listTenantsQuerySchema.parse({ page: 0 })).toThrow();
    expect(() => listTenantsQuerySchema.parse({ sortBy: 'invalidField' })).toThrow();
  });

  it('validates status mutation schemas and rejects short/missing reasons', () => {
    expect(() => updateTenantStatusSchema.parse({ status: 'SUSPENDED', reason: 'abc' })).toThrow();
    expect(() =>
      updateTenantStatusSchema.parse({ status: 'DELETED', reason: 'Valid reason here' }),
    ).toThrow();
    expect(
      updateTenantStatusSchema.parse({
        status: 'SUSPENDED',
        reason: '  Billing delinquency detected  ',
      }),
    ).toEqual({
      status: 'SUSPENDED',
      reason: 'Billing delinquency detected',
    });

    expect(() => updateMembershipStatusSchema.parse({ status: 'ACTIVE', reason: 'no' })).toThrow();
    expect(() => removeMembershipSchema.parse({ reason: '1234' })).toThrow();
    expect(() => tenantIdParamSchema.parse({ tenantId: 'not-a-uuid' })).toThrow();
    expect(listMembershipsQuerySchema.parse({ status: 'ACTIVE' })).toEqual({
      page: 1,
      pageSize: 20,
      status: 'ACTIVE',
    });
  });

  it('delegates PlatformAdminService calls cleanly to repository', async () => {
    const mockRepo = {
      getOverviewMetrics: vi.fn().mockResolvedValue({
        metrics: { totalTenants: 2, activeTenants: 1, suspendedTenants: 1, totalUsers: 4 },
        recentTenants: [],
      }),
      listTenants: vi.fn().mockResolvedValue({
        items: [],
        pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 1 },
      }),
      getTenantDetails: vi.fn(),
      updateTenantStatus: vi.fn(),
      listTenantMemberships: vi.fn(),
      updateMembershipStatus: vi.fn(),
      removeMembership: vi.fn(),
    } as unknown as PlatformAdminRepository;

    const service = new PlatformAdminService(mockRepo);
    const overview = await service.getOverview();
    expect(overview.metrics.totalTenants).toBe(2);
    expect(mockRepo.getOverviewMetrics).toHaveBeenCalledTimes(1);

    await service.updateTenantStatus(
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      { status: 'SUSPENDED', reason: 'Policy breach investigation' },
      '127.0.0.1',
    );
    expect(mockRepo.updateTenantStatus).toHaveBeenCalledWith(
      '11111111-1111-4111-8111-111111111111',
      'SUSPENDED',
      '22222222-2222-4222-8222-222222222222',
      'Policy breach investigation',
      '127.0.0.1',
    );
  });

  it('validates addTenantOwnerSchema and transferOwnershipSchema', () => {
    expect(() =>
      addTenantOwnerSchema.parse({
        name: 'A',
        email: 'bad-email',
        reason: 'Onboarding',
      }),
    ).toThrow();

    const parsedOwner = addTenantOwnerSchema.parse({
      name: '  Rajesh Sharma ',
      email: 'Rajesh@Business.in',
      mobileNumber: '+91 9876543210',
      accountStatus: 'ACTIVE',
      reason: 'Onboarding primary owner',
    });
    expect(parsedOwner.name).toBe('Rajesh Sharma');
    expect(parsedOwner.accountStatus).toBe('ACTIVE');

    expect(() =>
      transferOwnershipSchema.parse({
        fromMembershipId: 'not-uuid',
        toUserEmail: 'new@business.in',
        reason: 'Valid reason',
      }),
    ).toThrow();
  });

  it('rejects unauthenticated and non-platform-admin users (e.g. Tenant Owner) via requirePlatformAdmin', () => {
    const nextUnauth = vi.fn();
    requirePlatformAdmin({} as never, {} as never, nextUnauth);
    expect(nextUnauth).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 401, message: 'Authentication required' }),
    );

    const nextForbidden = vi.fn();
    requirePlatformAdmin(
      {
        auth: {
          userId: 'u-1',
          sessionId: 's-1',
          activeTenantId: 't-1',
          isPlatformAdmin: false,
        },
      } as never,
      {} as never,
      nextForbidden,
    );
    expect(nextForbidden).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Platform administrator access required',
      }),
    );
  });

  it('adds a new owner with password-setup token and reuses existing user safely', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const actorId = '22222222-2222-4222-8222-222222222222';
    const createdUserId = '33333333-3333-4333-8333-333333333333';
    const createdMembershipId = '44444444-4444-4444-8444-444444444444';

    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: tenantId }]),
      tenant: { findUnique: vi.fn().mockResolvedValue({ id: tenantId, status: 'ACTIVE' }) },
      role: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce({ id: 'role-owner', name: 'Tenant Owner' }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({
          id: createdUserId,
          name: 'Rajesh Sharma',
          email: 'rajesh@business.in',
          status: 'ACTIVE',
          deletedAt: null,
          createdAt: new Date('2026-12-08T10:00:00.000Z'),
        }),
      },
      authToken: { create: vi.fn().mockResolvedValue({ id: 'tok-1' }) },
      tenantMembership: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({
          id: createdMembershipId,
          status: 'ACTIVE',
          createdAt: new Date('2026-12-08T10:00:00.000Z'),
        }),
      },
      auditLog: { create: vi.fn().mockResolvedValue({ id: 'aud-1' }) },
    };

    const db = {
      client: {
        $transaction: vi.fn(async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
      },
    } as unknown as DatabaseService;

    const repo = new PlatformAdminRepository(db);
    const result = await repo.addTenantOwner(
      tenantId,
      actorId,
      {
        name: 'Rajesh Sharma',
        email: 'Rajesh@Business.in',
        mobileNumber: '+919876543210',
        accountStatus: 'ACTIVE',
        reason: 'Onboarding primary owner',
      },
      '127.0.0.1',
    );

    expect(result.existingUserReused).toBe(false);
    expect(result.passwordSetupRequired).toBe(true);
    expect(result.owner.email).toBe('rajesh@business.in');
    expect(tx.authToken.create).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId,
          actorUserId: actorId,
          action: 'platform_admin.owner.created',
        }),
      }),
    );

    // Existing user who is already an active owner is rejected
    const txExisting = {
      ...tx,
      role: {
        findFirst: vi.fn().mockResolvedValue({ id: 'role-owner', name: 'Tenant Owner' }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: createdUserId,
          name: 'Rajesh Sharma',
          email: 'rajesh@business.in',
          status: 'ACTIVE',
          deletedAt: null,
          createdAt: new Date('2026-12-08T10:00:00.000Z'),
        }),
        create: vi.fn(),
      },
      tenantMembership: {
        findUnique: vi.fn().mockResolvedValue({
          id: createdMembershipId,
          status: 'ACTIVE',
          role: { name: 'Tenant Owner' },
        }),
      },
    };
    (db.client.$transaction as ReturnType<typeof vi.fn>).mockImplementationOnce(
      async (cb: (t: typeof txExisting) => Promise<unknown>) => cb(txExisting),
    );

    await expect(
      repo.addTenantOwner(tenantId, actorId, {
        name: 'Rajesh Sharma',
        email: 'rajesh@business.in',
        accountStatus: 'ACTIVE',
        reason: 'Duplicate check',
      }),
    ).rejects.toThrow('already an active owner');
    expect(txExisting.user.create).not.toHaveBeenCalled();
  });

  it('transfers ownership transactionally, revokes old owner sessions, and logs audit', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const actorId = '22222222-2222-4222-8222-222222222222';
    const oldOwnerId = '33333333-3333-4333-8333-333333333333';
    const newOwnerId = '44444444-4444-4444-8444-444444444444';
    const fromMembershipId = '55555555-5555-4555-8555-555555555555';

    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: tenantId }]),
      tenantMembership: {
        findFirst: vi.fn().mockResolvedValue({
          id: fromMembershipId,
          userId: oldOwnerId,
          role: { name: 'Tenant Owner' },
          user: { email: 'old@business.in', name: 'Old Owner' },
        }),
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({
          id: 'new-mem-1',
          status: 'ACTIVE',
          createdAt: new Date('2026-12-08T10:00:00.000Z'),
        }),
        update: vi.fn().mockResolvedValue({ id: fromMembershipId }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: newOwnerId,
          name: 'New Owner',
          email: 'new@business.in',
          status: 'ACTIVE',
          deletedAt: null,
          createdAt: new Date('2026-12-08T09:00:00.000Z'),
        }),
      },
      role: {
        findFirst: vi
          .fn()
          .mockResolvedValueOnce({ id: 'role-owner', name: 'Tenant Owner' })
          .mockResolvedValueOnce({ id: 'role-agent', name: 'Agent' }),
      },
      session: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: 'aud-2' }),
      },
    };

    const db = {
      client: {
        $transaction: vi.fn(async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
      },
    } as unknown as DatabaseService;

    const repo = new PlatformAdminRepository(db);
    const result = await repo.transferOwnership(
      tenantId,
      actorId,
      {
        fromMembershipId,
        toUserEmail: 'new@business.in',
        previousOwnerAction: 'DEMOTE_TO_AGENT',
        reason: 'Business ownership handover',
      },
      '127.0.0.1',
    );

    expect(result.previousOwnerUserId).toBe(oldOwnerId);
    expect(result.newOwner.email).toBe('new@business.in');
    expect(tx.session.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: oldOwnerId, activeTenantId: tenantId }),
      }),
    );
    expect(tx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'platform_admin.owner.transferred',
          tenantId,
          actorUserId: actorId,
        }),
      }),
    );
  });

  it('blocks removing final active owner and allows removal when replacement exists', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const actorId = '22222222-2222-4222-8222-222222222222';
    const ownerUserId = '33333333-3333-4333-8333-333333333333';
    const membershipId = '55555555-5555-4555-8555-555555555555';

    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: tenantId }]),
      tenantMembership: {
        findFirst: vi.fn().mockResolvedValue({
          id: membershipId,
          tenantId,
          userId: ownerUserId,
          status: 'ACTIVE',
          role: { id: 'role-owner', name: 'Tenant Owner' },
          user: { email: 'owner@business.in' },
        }),
        count: vi.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(1),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      session: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: 'aud-3' }),
      },
    };

    const db = {
      client: {
        $transaction: vi.fn(async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
      },
    } as unknown as DatabaseService;

    const repo = new PlatformAdminRepository(db);

    // 1. Final owner -> rejected
    await expect(
      repo.removeTenantOwner(tenantId, membershipId, actorId, 'Removing final owner'),
    ).rejects.toThrow('final active Tenant Owner');
    expect(tx.tenantMembership.deleteMany).not.toHaveBeenCalled();

    // 2. Replacement exists -> removed safely, session revoked, audit logged
    const removed = await repo.removeTenantOwner(
      tenantId,
      membershipId,
      actorId,
      'Owner stepped down',
      '127.0.0.1',
    );
    expect(removed).toEqual({ removed: true, membershipId, tenantId });
    expect(tx.session.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'platform_admin.owner.removed',
          tenantId,
          actorUserId: actorId,
        }),
      }),
    );
  });
});
