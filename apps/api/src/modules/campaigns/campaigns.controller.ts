import type { NextFunction, Request, Response } from 'express';
import { buildSuccessResponse } from '../../common/utils/api-response.js';
import type { CampaignsService } from './campaigns.service.js';
import type {
  CreateCampaignDto,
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
}
