import type { Request, Response } from 'express';
import { buildSuccessResponse } from '../../common/utils/api-response.js';
import type { TemplatesRepository } from './templates.repository.js';
import type { TemplatesService } from './templates.service.js';
import { listTemplatesQuerySchema, type SyncTemplatesDto } from './templates.schema.js';

export class TemplatesController {
  constructor(
    private readonly repository: TemplatesRepository,
    private readonly service: TemplatesService,
  ) {}

  listTemplates = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const query = listTemplatesQuerySchema.parse(req.query);
    const result = await this.repository.listTemplates(
      req.tenant!.tenantId,
      req.auth!.userId,
      query,
    );
    res.status(200).json(buildSuccessResponse(result, requestId));
  };

  syncTemplates = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const dto = req.body as SyncTemplatesDto;
    const result = await this.service.syncTemplates(
      req.tenant!.tenantId,
      req.auth!.userId,
      dto.wabaId,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(result, requestId));
  };
}
