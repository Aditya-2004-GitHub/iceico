import { describe, expect, it, vi } from 'vitest';
import { parseApiEnv } from '../config/env.js';
import {
  listMembershipsQuerySchema,
  listTenantsQuerySchema,
  removeMembershipSchema,
  tenantIdParamSchema,
  updateMembershipStatusSchema,
  updateTenantStatusSchema,
} from '../modules/platform-admin/platform-admin.schema.js';
import { PlatformAdminService } from '../modules/platform-admin/platform-admin.service.js';
import type { PlatformAdminRepository } from '../modules/platform-admin/platform-admin.repository.js';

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
});
