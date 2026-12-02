import type { Request, Response } from 'express';
import type { ApiEnv } from '../../config/env.js';
import type { AppLogger } from '../../common/logger/logger.js';
import { AppError } from '../../common/errors/app-error.js';
import { buildSuccessResponse } from '../../common/utils/api-response.js';
import type { MetaService } from './meta.service.js';
import type { MetaWebhookIngestionService } from './meta.webhook-ingestor.js';
import type {
  EmbeddedSignupCallbackDto,
  MetaDiagnosticsRequestDto,
  MetaWebhookVerifyQueryDto,
  WabaIdParamDto,
} from './meta.schema.js';
import {
  summarizeMetaWebhookPayload,
  verifyMetaWebhookChallenge,
  verifyMetaWebhookSignature,
} from './meta.webhook.js';

export class MetaController {
  constructor(
    private readonly service: MetaService,
    private readonly env: ApiEnv,
    private readonly logger?: AppLogger,
    private readonly ingestionService?: MetaWebhookIngestionService,
  ) {}

  private requestId(res: Response): string {
    return String(res.locals.requestId ?? 'unknown');
  }

  getEmbeddedSignupConfig = (_req: Request, res: Response): void => {
    const config = this.service.getEmbeddedSignupConfig();
    res.status(200).json(buildSuccessResponse(config, this.requestId(res)));
  };

  createEmbeddedSignupSession = async (req: Request, res: Response): Promise<void> => {
    const session = await this.service.createEmbeddedSignupSession(
      req.tenant!.tenantId,
      req.auth!.userId,
      req.ip,
    );
    res.status(201).json(buildSuccessResponse(session, this.requestId(res)));
  };

  handleEmbeddedSignupCallback = async (req: Request, res: Response): Promise<void> => {
    const body = req.body as EmbeddedSignupCallbackDto;
    const result = await this.service.handleEmbeddedSignupCallback(
      req.tenant!.tenantId,
      req.auth!.userId,
      body,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  listConnectedAssets = async (req: Request, res: Response): Promise<void> => {
    const assets = await this.service.listConnectedAssets(req.tenant!.tenantId, req.auth!.userId);
    res.status(200).json(buildSuccessResponse({ assets }, this.requestId(res)));
  };

  disconnectWaba = async (req: Request, res: Response): Promise<void> => {
    const { wabaId } = req.validatedParams as WabaIdParamDto;
    const result = await this.service.disconnectWaba(
      req.tenant!.tenantId,
      req.auth!.userId,
      wabaId,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  runPlatformAdminDiagnostics = async (req: Request, res: Response): Promise<void> => {
    const body = req.body as MetaDiagnosticsRequestDto;
    const diagnostics = await this.service.runPlatformAdminDiagnostics(body);
    res.status(200).json(buildSuccessResponse({ diagnostics }, this.requestId(res)));
  };

  verifyWebhook = (req: Request, res: Response): void => {
    const query = req.validatedQuery as MetaWebhookVerifyQueryDto;
    const challenge = verifyMetaWebhookChallenge(query, this.env.META_WEBHOOK_VERIFY_TOKEN);
    res.status(200).type('text/plain').send(challenge);
  };

  receiveWebhookEvent = async (req: Request, res: Response): Promise<void> => {
    verifyMetaWebhookSignature(
      req.rawBody,
      req.header('x-hub-signature-256'),
      this.env.META_APP_SECRET,
    );

    if (!this.ingestionService) {
      throw new AppError(
        503,
        'WEBHOOK_INGEST_NOT_CONFIGURED',
        'Durable webhook ingestion database is not configured',
      );
    }

    const summary = summarizeMetaWebhookPayload(req.body);
    const ingestion = await this.ingestionService.ingestWebhookPayload(req.body);

    this.logger?.info(
      {
        requestId: this.requestId(res),
        object: summary.object,
        entryCount: summary.entryCount,
        messageCount: summary.messageCount,
        statusCount: summary.statusCount,
        templateStatusCount: summary.templateStatusCount,
        otherFieldCount: summary.otherFieldCount,
        events: summary.events,
        accepted: ingestion.accepted,
        duplicates: ingestion.duplicates,
        quarantined: ingestion.quarantined,
        dispatched: ingestion.dispatched,
        pendingDispatchRecovery: ingestion.pendingDispatchRecovery,
      },
      'Durably ingested Meta webhook event',
    );

    res.status(200).json(buildSuccessResponse(ingestion, this.requestId(res)));
  };
}
