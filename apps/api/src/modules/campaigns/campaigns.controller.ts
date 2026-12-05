import type { NextFunction, Request, Response } from 'express';
import { buildSuccessResponse } from '../../common/utils/api-response.js';
import type { CampaignsService } from './campaigns.service.js';
import type {
  AudienceSelectionDto,
  CreateCampaignDto,
  DispatchCampaignDto,
  ListCampaignExclusionsQueryDto,
  ListCampaignRecipientsQueryDto,
  ListCampaignsQueryDto,
  UpdateCampaignDto,
} from './campaigns.schema.js';

export class CampaignsController {
  constructor(private readonly service: CampaignsService) {}

  createCampaign = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const data = await this.service.createCampaign(
        req.tenant!.tenantId,
        req.auth!.userId,
        req.body as CreateCampaignDto,
        req.ip,
      );
      res.status(201).json(buildSuccessResponse(data, String(res.locals.requestId ?? 'unknown')));
    } catch (error) {
      next(error);
    }
  };

  listCampaigns = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const data = await this.service.listCampaigns(
        req.tenant!.tenantId,
        req.validatedQuery as ListCampaignsQueryDto,
      );
      res.status(200).json(buildSuccessResponse(data, String(res.locals.requestId ?? 'unknown')));
    } catch (error) {
      next(error);
    }
  };

  getCampaign = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const data = await this.service.getCampaignById(
        req.tenant!.tenantId,
        String(req.params.campaignId),
      );
      res.status(200).json(buildSuccessResponse(data, String(res.locals.requestId ?? 'unknown')));
    } catch (error) {
      next(error);
    }
  };

  updateCampaign = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const data = await this.service.updateCampaign(
        req.tenant!.tenantId,
        req.auth!.userId,
        String(req.params.campaignId),
        req.body as UpdateCampaignDto,
        req.ip,
      );
      res.status(200).json(buildSuccessResponse(data, String(res.locals.requestId ?? 'unknown')));
    } catch (error) {
      next(error);
    }
  };

  deleteCampaign = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const data = await this.service.deleteCampaign(
        req.tenant!.tenantId,
        req.auth!.userId,
        String(req.params.campaignId),
        req.ip,
      );
      res.status(200).json(buildSuccessResponse(data, String(res.locals.requestId ?? 'unknown')));
    } catch (error) {
      next(error);
    }
  };

  listRecipients = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const data = await this.service.listCampaignRecipients(
        req.tenant!.tenantId,
        String(req.params.campaignId),
        req.validatedQuery as ListCampaignRecipientsQueryDto,
      );
      res.status(200).json(buildSuccessResponse(data, String(res.locals.requestId ?? 'unknown')));
    } catch (error) {
      next(error);
    }
  };

  getStats = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const data = await this.service.getCampaignStats(
        req.tenant!.tenantId,
        String(req.params.campaignId),
      );
      res.status(200).json(buildSuccessResponse(data, String(res.locals.requestId ?? 'unknown')));
    } catch (error) {
      next(error);
    }
  };

  previewAudience = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const data = await this.service.previewAudience(
        req.tenant!.tenantId,
        String(req.params.campaignId),
        req.body as AudienceSelectionDto,
      );
      res.status(200).json(buildSuccessResponse(data, String(res.locals.requestId ?? 'unknown')));
    } catch (error) {
      next(error);
    }
  };

  materializeAudience = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const data = await this.service.materializeAudience(
        req.tenant!.tenantId,
        req.auth!.userId,
        String(req.params.campaignId),
        req.body as AudienceSelectionDto,
        req.ip,
      );
      res.status(200).json(buildSuccessResponse(data, String(res.locals.requestId ?? 'unknown')));
    } catch (error) {
      next(error);
    }
  };

  getAudienceStatus = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const data = await this.service.getAudienceStatus(
        req.tenant!.tenantId,
        String(req.params.campaignId),
      );
      res.status(200).json(buildSuccessResponse(data, String(res.locals.requestId ?? 'unknown')));
    } catch (error) {
      next(error);
    }
  };

  listExclusions = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const data = await this.service.listCampaignExclusions(
        req.tenant!.tenantId,
        String(req.params.campaignId),
        req.validatedQuery as ListCampaignExclusionsQueryDto,
      );
      res.status(200).json(buildSuccessResponse(data, String(res.locals.requestId ?? 'unknown')));
    } catch (error) {
      next(error);
    }
  };

  dispatchCampaign = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const body = (req.body as DispatchCampaignDto | undefined) ?? { batchSize: 100 };
      const data = await this.service.dispatchCampaign(
        req.tenant!.tenantId,
        req.auth!.userId,
        String(req.params.campaignId),
        body.batchSize,
        req.ip,
      );
      res.status(202).json(buildSuccessResponse(data, String(res.locals.requestId ?? 'unknown')));
    } catch (error) {
      next(error);
    }
  };
}
