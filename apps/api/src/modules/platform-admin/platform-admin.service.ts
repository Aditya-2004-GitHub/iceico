import type {
  ListMembershipsQueryDto,
  ListTenantsQueryDto,
  RemoveMembershipDto,
  UpdateMembershipStatusDto,
  UpdateTenantStatusDto,
} from './platform-admin.schema.js';
import type {
  PaginatedResult,
  PlatformAdminOverviewDto,
  PlatformAdminRepository,
  PlatformTenantDetailDto,
  PlatformTenantMembershipDto,
  PlatformTenantSummaryDto,
} from './platform-admin.repository.js';

export class PlatformAdminService {
  constructor(private readonly repository: PlatformAdminRepository) {}

  async getOverview(): Promise<PlatformAdminOverviewDto> {
    return this.repository.getOverviewMetrics();
  }

  async listTenants(
    query: ListTenantsQueryDto,
  ): Promise<PaginatedResult<PlatformTenantSummaryDto>> {
    return this.repository.listTenants(query);
  }

  async getTenantDetails(tenantId: string): Promise<PlatformTenantDetailDto> {
    return this.repository.getTenantDetails(tenantId);
  }

  async updateTenantStatus(
    tenantId: string,
    actorUserId: string,
    dto: UpdateTenantStatusDto,
    ip?: string,
  ): Promise<PlatformTenantSummaryDto> {
    return this.repository.updateTenantStatus(tenantId, dto.status, actorUserId, dto.reason, ip);
  }

  async listTenantMemberships(
    tenantId: string,
    query: ListMembershipsQueryDto,
  ): Promise<PaginatedResult<PlatformTenantMembershipDto>> {
    return this.repository.listTenantMemberships(tenantId, query);
  }

  async updateMembershipStatus(
    tenantId: string,
    membershipId: string,
    actorUserId: string,
    dto: UpdateMembershipStatusDto,
    ip?: string,
  ): Promise<PlatformTenantMembershipDto> {
    return this.repository.updateMembershipStatus(
      tenantId,
      membershipId,
      dto.status,
      actorUserId,
      dto.reason,
      ip,
    );
  }

  async removeMembership(
    tenantId: string,
    membershipId: string,
    actorUserId: string,
    dto: RemoveMembershipDto,
    ip?: string,
  ): Promise<{ removed: true; membershipId: string; tenantId: string }> {
    return this.repository.removeMembership(tenantId, membershipId, actorUserId, dto.reason, ip);
  }
}
