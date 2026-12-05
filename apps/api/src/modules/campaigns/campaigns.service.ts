import type { CampaignDispatchDispatcher } from './campaigns.dispatcher.js';
import type { CampaignsRepository } from './campaigns.repository.js';
import type { AppLogger } from '../../common/logger/logger.js';
import type {
  AudienceSelectionDto,
  CreateCampaignDto,
  ListCampaignExclusionsQueryDto,
  ListCampaignRecipientsQueryDto,
  ListCampaignsQueryDto,
  UpdateCampaignDto,
} from './campaigns.schema.js';

export class CampaignsService {
  constructor(
    private readonly repository: CampaignsRepository,
    private readonly dispatcher?: CampaignDispatchDispatcher,
    private readonly logger?: AppLogger,
  ) {}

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

  async dispatchCampaign(
    tenantId: string,
    actorUserId: string,
    campaignId: string,
    batchSize = 100,
    ip?: string,
  ) {
    const result = await this.repository.requestCampaignDispatch(
      tenantId,
      actorUserId,
      campaignId,
      ip,
    );
    if (
      result.alreadyDispatched &&
      (result.dispatchPreparedAt !== null || result.dispatchEnqueuedAt !== null)
    ) {
      return {
        campaign: result.campaign,
        enqueued: result.dispatchEnqueuedAt !== null,
        alreadyDispatched: true,
      };
    }
    if (!this.dispatcher) {
      return {
        campaign: result.campaign,
        enqueued: false,
        alreadyDispatched: result.alreadyDispatched,
      };
    }

    try {
      await this.dispatcher.enqueue({
        campaignId: result.campaign.id,
        tenantId,
        dispatchGeneration: result.dispatchGeneration,
        batchSize,
        trigger: 'manual',
      });
      await this.repository.markDispatchEnqueued(
        tenantId,
        result.campaign.id,
        result.dispatchGeneration,
      );
      return {
        campaign: result.campaign,
        enqueued: true,
        alreadyDispatched: result.alreadyDispatched,
      };
    } catch (err) {
      this.logger?.warn(
        {
          tenantId,
          campaignId: result.campaign.id,
          errName: err instanceof Error ? err.name : 'UnknownError',
        },
        'Campaign dispatch persisted as QUEUED; BullMQ enqueue failed and awaits recovery sweep',
      );
      return {
        campaign: result.campaign,
        enqueued: false,
        alreadyDispatched: result.alreadyDispatched,
      };
    }
  }
}
