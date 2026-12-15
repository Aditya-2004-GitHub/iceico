import type { Request, Response } from 'express';
import { buildSuccessResponse } from '../../common/utils/api-response.js';
import type { PlatformAdminService } from './platform-admin.service.js';
import type {
  AddTenantOwnerDto,
  CreateTenantDto,
  DeleteTenantDto,
  ListMembershipsQueryDto,
  ListTenantsQueryDto,
  MembershipIdParamDto,
  RemoveMembershipDto,
  TenantIdParamDto,
  TransferOwnershipDto,
  UpdateMembershipStatusDto,
  UpdateTenantStatusDto,
} from './platform-admin.schema.js';

export class PlatformAdminController {
  constructor(private readonly service: PlatformAdminService) {}

  private requestId(res: Response): string {
    return String(res.locals.requestId ?? 'unknown');
  }

  getOverview = async (_req: Request, res: Response): Promise<void> => {
    const overview = await this.service.getOverview();
    res.status(200).json(buildSuccessResponse(overview, this.requestId(res)));
  };

  listTenants = async (req: Request, res: Response): Promise<void> => {
    const query = req.validatedQuery as ListTenantsQueryDto;
    const result = await this.service.listTenants(query);
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  getTenantDetails = async (req: Request, res: Response): Promise<void> => {
    const { tenantId } = req.validatedParams as TenantIdParamDto;
    const tenant = await this.service.getTenantDetails(tenantId);
    res.status(200).json(buildSuccessResponse({ tenant }, this.requestId(res)));
  };

  updateTenantStatus = async (req: Request, res: Response): Promise<void> => {
    const { tenantId } = req.validatedParams as TenantIdParamDto;
    const body = req.body as UpdateTenantStatusDto;
    const tenant = await this.service.updateTenantStatus(tenantId, req.auth!.userId, body, req.ip);
    res.status(200).json(buildSuccessResponse({ tenant }, this.requestId(res)));
  };

  listTenantMemberships = async (req: Request, res: Response): Promise<void> => {
    const { tenantId } = req.validatedParams as TenantIdParamDto;
    const query = req.validatedQuery as ListMembershipsQueryDto;
    const result = await this.service.listTenantMemberships(tenantId, query);
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  updateMembershipStatus = async (req: Request, res: Response): Promise<void> => {
    const { tenantId, membershipId } = req.validatedParams as MembershipIdParamDto;
    const body = req.body as UpdateMembershipStatusDto;
    const membership = await this.service.updateMembershipStatus(
      tenantId,
      membershipId,
      req.auth!.userId,
      body,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse({ membership }, this.requestId(res)));
  };

  removeMembership = async (req: Request, res: Response): Promise<void> => {
    const { tenantId, membershipId } = req.validatedParams as MembershipIdParamDto;
    const body = req.body as RemoveMembershipDto;
    const result = await this.service.removeMembership(
      tenantId,
      membershipId,
      req.auth!.userId,
      body,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  createTenant = async (req: Request, res: Response): Promise<void> => {
    const body = req.body as CreateTenantDto;
    const result = await this.service.createBusinessWorkspace(req.auth!.userId, body, req.ip);
    res.status(201).json(buildSuccessResponse(result, this.requestId(res)));
  };

  deleteTenant = async (req: Request, res: Response): Promise<void> => {
    const { tenantId } = req.validatedParams as TenantIdParamDto;
    const body = req.body as DeleteTenantDto;
    const result = await this.service.deleteBusinessWorkspace(
      tenantId,
      req.auth!.userId,
      body,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  addTenantOwner = async (req: Request, res: Response): Promise<void> => {
    const { tenantId } = req.validatedParams as TenantIdParamDto;
    const body = req.body as AddTenantOwnerDto;
    const result = await this.service.addTenantOwner(tenantId, req.auth!.userId, body, req.ip);
    res.status(201).json(buildSuccessResponse(result, this.requestId(res)));
  };

  transferOwnership = async (req: Request, res: Response): Promise<void> => {
    const { tenantId } = req.validatedParams as TenantIdParamDto;
    const body = req.body as TransferOwnershipDto;
    const result = await this.service.transferOwnership(tenantId, req.auth!.userId, body, req.ip);
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  removeTenantOwner = async (req: Request, res: Response): Promise<void> => {
    const { tenantId, membershipId } = req.validatedParams as MembershipIdParamDto;
    const body = req.body as RemoveMembershipDto;
    const result = await this.service.removeTenantOwner(
      tenantId,
      membershipId,
      req.auth!.userId,
      body,
      req.ip,
    );
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };
}
