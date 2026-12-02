import type { Request, Response } from 'express';
import { buildSuccessResponse } from '../../common/utils/api-response.js';
import type { GroupsRepository } from './groups.repository.js';
import {
  groupIdParamSchema,
  groupMemberParamSchema,
  listGroupMembersQuerySchema,
  listGroupsQuerySchema,
  type AddGroupMembersDto,
  type CreateGroupDto,
  type UpdateGroupDto,
} from './groups.schema.js';

export class GroupsController {
  constructor(private readonly repository: GroupsRepository) {}

  createGroup = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const dto = req.body as CreateGroupDto;
    const group = await this.repository.createGroup(
      req.tenant!.tenantId,
      req.auth!.userId,
      dto,
      req.ip,
    );
    res.status(201).json(buildSuccessResponse(group, requestId));
  };

  listGroups = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const query = listGroupsQuerySchema.parse(req.query);
    const result = await this.repository.listGroups(req.tenant!.tenantId, req.auth!.userId, query);
    res.status(200).json(buildSuccessResponse(result, requestId));
  };

  getGroup = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { groupId } = groupIdParamSchema.parse(req.params);
    const group = await this.repository.getGroup(req.tenant!.tenantId, req.auth!.userId, groupId);
    res.status(200).json(buildSuccessResponse(group, requestId));
  };

  updateGroup = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { groupId } = groupIdParamSchema.parse(req.params);
    const dto = req.body as UpdateGroupDto;
    const updated = await this.repository.updateGroup(
      req.tenant!.tenantId,
      req.auth!.userId,
      groupId,
      dto,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(updated, requestId));
  };

  archiveGroup = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { groupId } = groupIdParamSchema.parse(req.params);
    const updated = await this.repository.setArchiveState(
      req.tenant!.tenantId,
      req.auth!.userId,
      groupId,
      true,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(updated, requestId));
  };

  restoreGroup = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { groupId } = groupIdParamSchema.parse(req.params);
    const updated = await this.repository.setArchiveState(
      req.tenant!.tenantId,
      req.auth!.userId,
      groupId,
      false,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(updated, requestId));
  };

  addMembers = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { groupId } = groupIdParamSchema.parse(req.params);
    const dto = req.body as AddGroupMembersDto;
    const result = await this.repository.addMembers(
      req.tenant!.tenantId,
      req.auth!.userId,
      groupId,
      dto,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(result, requestId));
  };

  removeMember = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { groupId, contactId } = groupMemberParamSchema.parse(req.params);
    const result = await this.repository.removeMember(
      req.tenant!.tenantId,
      req.auth!.userId,
      groupId,
      contactId,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(result, requestId));
  };

  listMembers = async (req: Request, res: Response): Promise<void> => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const { groupId } = groupIdParamSchema.parse(req.params);
    const query = listGroupMembersQuerySchema.parse(req.query);
    const result = await this.repository.listMembers(
      req.tenant!.tenantId,
      req.auth!.userId,
      groupId,
      query,
    );
    res.status(200).json(buildSuccessResponse(result, requestId));
  };
}
