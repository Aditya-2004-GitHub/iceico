import type { CampaignsRepository } from './campaigns.repository.js';
import type {
  AudienceSelectionDto,
  CreateCampaignDto,
  ListCampaignExclusionsQueryDto,
  ListCampaignRecipientsQueryDto,
  ListCampaignsQueryDto,
  UpdateCampaignDto,
} from './campaigns.schema.js';

export class CampaignsService {
  constructor(private readonly repository: CampaignsRepository) {}

  async createCampaign(tenantId: string, actorUserId: string, dto: CreateCampaignDto, ip?: string) {
    return this.repository.createCampaign(tenantId, actorUserId, dto, ip);
  }

  async listCampaigns(tenantId: string, query: ListCampaignsQueryDto) {
    return this.repository.listCampaigns(tenantId, query);
  }

  async getCampaignById(tenantId: string, campaignId: string) {
    return this.repository.getCampaignById(tenantId, campaignId);
  }

  async updateCampaign(
    tenantId: string,
    actorUserId: string,
    campaignId: string,
    dto: UpdateCampaignDto,
    ip?: string,
  ) {
    return this.repository.updateCampaign(tenantId, actorUserId, campaignId, dto, ip);
  }

  async deleteCampaign(tenantId: string, actorUserId: string, campaignId: string, ip?: string) {
    return this.repository.deleteCampaign(tenantId, actorUserId, campaignId, ip);
  }

  async listCampaignRecipients(
    tenantId: string,
    campaignId: string,
    query: ListCampaignRecipientsQueryDto,
  ) {
    return this.repository.listCampaignRecipients(tenantId, campaignId, query);
  }

  async getCampaignStats(tenantId: string, campaignId: string) {
    return this.repository.getCampaignStats(tenantId, campaignId);
  }

  async previewAudience(tenantId: string, campaignId: string, dto: AudienceSelectionDto) {
    return this.repository.previewAudience(tenantId, campaignId, dto);
  }

  async materializeAudience(
    tenantId: string,
    actorUserId: string,
    campaignId: string,
    dto: AudienceSelectionDto,
    ip?: string,
  ) {
    return this.repository.materializeAudience(tenantId, actorUserId, campaignId, dto, ip);
  }

  async getAudienceStatus(tenantId: string, campaignId: string) {
    return this.repository.getAudienceStatus(tenantId, campaignId);
  }

  async listCampaignExclusions(
    tenantId: string,
    campaignId: string,
    query: ListCampaignExclusionsQueryDto,
  ) {
    return this.repository.listCampaignExclusions(tenantId, campaignId, query);
  }
}
