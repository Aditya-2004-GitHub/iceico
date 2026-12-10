import type {
  AddTenantOwnerDto,
  ListMembershipsQueryDto,
  ListTenantsQueryDto,
  RemoveMembershipDto,
  TransferOwnershipDto,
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
  TenantOwnerSummaryDto,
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

  async addTenantOwner(
    tenantId: string,
    actorUserId: string,
    dto: AddTenantOwnerDto,
    ip?: string,
  ): Promise<{
    owner: TenantOwnerSummaryDto;
    existingUserReused: boolean;
    passwordSetupRequired: boolean;
  }> {
    return this.repository.addTenantOwner(tenantId, actorUserId, dto, ip);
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
    return this.repository.transferOwnership(tenantId, actorUserId, dto, ip);
  }

  async removeTenantOwner(
    tenantId: string,
    membershipId: string,
    actorUserId: string,
    dto: RemoveMembershipDto,
    ip?: string,
  ): Promise<{ removed: true; membershipId: string; tenantId: string }> {
    return this.repository.removeTenantOwner(tenantId, membershipId, actorUserId, dto.reason, ip);
  }
}
