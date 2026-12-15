import type { Request, Response } from 'express';
import { buildSuccessResponse } from '../../common/utils/api-response.js';
import type { ConversationsService } from './conversations.service.js';
import type {
  AssignConversationDto,
  ListConversationMessagesQueryDto,
  ListConversationsQueryDto,
  UpdateConversationStatusDto,
} from './conversations.schema.js';

export class ConversationsController {
  constructor(private readonly service: ConversationsService) {}

  private requestId(res: Response): string {
    return String(res.locals.requestId ?? 'unknown');
  }

  listConversations = async (req: Request, res: Response): Promise<void> => {
    const query = (req.validatedQuery ?? req.query) as ListConversationsQueryDto;
    const result = await this.service.listConversations(
      req.tenant!.tenantId,
      req.auth!.userId,
      query,
      req.tenant!.permissions.has('inbox:read_all'),
    );
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  listAssignableMembers = async (req: Request, res: Response): Promise<void> => {
    const members = await this.service.listAssignableMembers(req.tenant!.tenantId);
    res.status(200).json(buildSuccessResponse({ members }, this.requestId(res)));
  };

  getConversation = async (req: Request, res: Response): Promise<void> => {
    const conversation = await this.service.getConversationById(
      req.tenant!.tenantId,
      String(req.params['conversationId']),
      {
        currentUserId: req.auth!.userId,
        canReadAll: req.tenant!.permissions.has('inbox:read_all'),
      },
    );
    res.status(200).json(buildSuccessResponse({ conversation }, this.requestId(res)));
  };

  listConversationMessages = async (req: Request, res: Response): Promise<void> => {
    const query = (req.validatedQuery ?? req.query) as ListConversationMessagesQueryDto;
    const result = await this.service.listConversationMessages(
      req.tenant!.tenantId,
      String(req.params['conversationId']),
      query,
      {
        currentUserId: req.auth!.userId,
        canReadAll: req.tenant!.permissions.has('inbox:read_all'),
      },
    );
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  assignConversation = async (req: Request, res: Response): Promise<void> => {
    const body = req.body as AssignConversationDto;
    const conversation = await this.service.assignConversation(
      req.tenant!.tenantId,
      req.auth!.userId,
      String(req.params['conversationId']),
      body.assignedUserId,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse({ conversation }, this.requestId(res)));
  };

  updateStatus = async (req: Request, res: Response): Promise<void> => {
    const body = req.body as UpdateConversationStatusDto;
    const conversation = await this.service.updateConversationStatus(
      req.tenant!.tenantId,
      req.auth!.userId,
      String(req.params['conversationId']),
      body.status,
      req.ip,
      req.tenant!.permissions.has('inbox:read_all'),
    );
    res.status(200).json(buildSuccessResponse({ conversation }, this.requestId(res)));
  };

  markRead = async (req: Request, res: Response): Promise<void> => {
    const conversation = await this.service.markConversationRead(
      req.tenant!.tenantId,
      String(req.params['conversationId']),
      {
        currentUserId: req.auth!.userId,
        canReadAll: req.tenant!.permissions.has('inbox:read_all'),
      },
    );
    res.status(200).json(buildSuccessResponse({ conversation }, this.requestId(res)));
  };
}
