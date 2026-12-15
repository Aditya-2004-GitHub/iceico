import type { MailAdapter } from '../../infrastructure/mail/mail.adapter.js';
import type {
  AddTenantOwnerDto,
  CreateTenantDto,
  DeleteTenantDto,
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
  constructor(
    private readonly repository: PlatformAdminRepository,
    private readonly mailAdapter?: MailAdapter,
  ) {}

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

  async createBusinessWorkspace(
    actorUserId: string,
    dto: CreateTenantDto,
    ip?: string,
  ): Promise<{
    tenant: PlatformTenantSummaryDto;
    owner: TenantOwnerSummaryDto;
    existingUserReused: boolean;
    passwordSetupRequired: boolean;
  }> {
    const result = await this.repository.createBusinessWorkspace(actorUserId, dto, ip);
    if (result.passwordSetupRequired && result.passwordSetupToken && this.mailAdapter) {
      await this.mailAdapter.sendPasswordResetEmail({
        to: result.owner.email,
        name: result.owner.name,
        token: result.passwordSetupToken,
        expiresInMinutes: 24 * 60,
      });
    }
    return {
      tenant: result.tenant,
      owner: result.owner,
      existingUserReused: result.existingUserReused,
      passwordSetupRequired: result.passwordSetupRequired,
    };
  }

  async deleteBusinessWorkspace(
    tenantId: string,
    actorUserId: string,
    dto: DeleteTenantDto,
    ip?: string,
  ): Promise<{ deleted: true; tenantId: string; businessName: string; slug: string }> {
    return this.repository.deleteBusinessWorkspace(tenantId, actorUserId, dto.reason, ip);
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
    const result = await this.repository.addTenantOwner(tenantId, actorUserId, dto, ip);
    if (result.passwordSetupRequired && result.passwordSetupToken && this.mailAdapter) {
      await this.mailAdapter.sendPasswordResetEmail({
        to: result.owner.email,
        name: result.owner.name,
        token: result.passwordSetupToken,
        expiresInMinutes: 24 * 60,
      });
    }
    return {
      owner: result.owner,
      existingUserReused: result.existingUserReused,
      passwordSetupRequired: result.passwordSetupRequired,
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
