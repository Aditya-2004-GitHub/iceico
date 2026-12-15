import type { Request, Response } from 'express';
import { buildSuccessResponse } from '../../common/utils/api-response.js';
import type { MessagesRepository } from './messages.repository.js';
import type { MessagesService } from './messages.service.js';
import {
  contactMessagesParamSchema,
  listMessagesQuerySchema,
  messageIdParamSchema,
  type SendMediaMessageDto,
  type SendTemplateMessageDto,
  type SendTextMessageDto,
} from './messages.schema.js';

export class MessagesController {
  constructor(
    private readonly repository: MessagesRepository,
    private readonly service: MessagesService,
  ) {}

  sendText = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const headerKey = req.header('idempotency-key')?.trim() || undefined;
    const result = await this.service.sendTextMessage({
      tenantId: req.tenant!.tenantId,
      userId: req.auth!.userId,
      dto: req.body as SendTextMessageDto,
      idempotencyKey: headerKey,
      ip: req.ip,
      canSendToUnassigned: req.tenant!.permissions.has('inbox:read_all'),
    });
    res.status(result.idempotent ? 200 : 202).json(buildSuccessResponse(result, requestId));
  };

  sendTemplate = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const headerKey = req.header('idempotency-key')?.trim() || undefined;
    const result = await this.service.sendTemplateMessage({
      tenantId: req.tenant!.tenantId,
      userId: req.auth!.userId,
      dto: req.body as SendTemplateMessageDto,
      idempotencyKey: headerKey,
      ip: req.ip,
      canSendToUnassigned: req.tenant!.permissions.has('inbox:read_all'),
    });
    res.status(result.idempotent ? 200 : 202).json(buildSuccessResponse(result, requestId));
  };

  sendMedia = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const headerKey = req.header('idempotency-key')?.trim() || undefined;
    const result = await this.service.sendMediaMessage({
      tenantId: req.tenant!.tenantId,
      userId: req.auth!.userId,
      dto: req.body as SendMediaMessageDto,
      idempotencyKey: headerKey,
      ip: req.ip,
      canSendToUnassigned: req.tenant!.permissions.has('inbox:read_all'),
    });
    res.status(result.idempotent ? 200 : 202).json(buildSuccessResponse(result, requestId));
  };

  listMessages = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const query = listMessagesQuerySchema.parse(req.query);
    const canReadAll =
      req.tenant!.permissions.has('inbox:read_all') ||
      req.tenant!.permissions.has('contacts:browse');
    const result = await this.repository.listMessages(
      req.tenant!.tenantId,
      req.auth!.userId,
      query,
      canReadAll,
    );
    res.status(200).json(buildSuccessResponse(result, requestId));
  };

  getMessageDetails = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { messageId } = messageIdParamSchema.parse(req.params);
    const canReadAll =
      req.tenant!.permissions.has('inbox:read_all') ||
      req.tenant!.permissions.has('contacts:browse');
    const details = await this.repository.getMessageDetails(
      req.tenant!.tenantId,
      req.auth!.userId,
      messageId,
      canReadAll,
    );
    res.status(200).json(buildSuccessResponse(details, requestId));
  };

  listContactMessages = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { contactId } = contactMessagesParamSchema.parse(req.params);
    const query = listMessagesQuerySchema.parse(req.query);
    const canReadAll =
      req.tenant!.permissions.has('inbox:read_all') ||
      req.tenant!.permissions.has('contacts:browse');
    const result = await this.repository.listContactMessages(
      req.tenant!.tenantId,
      req.auth!.userId,
      contactId,
      query,
      canReadAll,
    );
    res.status(200).json(buildSuccessResponse(result, requestId));
  };
}
