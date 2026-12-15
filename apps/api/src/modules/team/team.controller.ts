import type { NextFunction, Request, Response } from 'express';
import type { PrismaClient } from '@whatsapp-saas/database';
import type { ApiEnv } from '../../config/env.js';
import { ACCESS_COOKIE_NAME } from '../../common/middleware/auth.middleware.js';
import { buildSuccessResponse } from '../../common/utils/api-response.js';
import { verifyAccessToken } from '../auth/auth.crypto.js';
import type { TeamService } from './team.service.js';
import type { AcceptInvitationDto, InviteMemberDto, UpdateMemberRoleDto } from './team.schema.js';

export class TeamController {
  constructor(
    private readonly service: TeamService,
    private readonly prisma: PrismaClient,
    private readonly env: ApiEnv,
  ) {}

  listRoles = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const roles = await this.service.listRoles(req.tenant!.tenantId);
      res.status(200).json(buildSuccessResponse({ roles }, String(res.locals.requestId)));
    } catch (error) {
      next(error);
    }
  };

  listMembers = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const members = await this.service.listMembers(req.tenant!.tenantId);
      res.status(200).json(buildSuccessResponse({ members }, String(res.locals.requestId)));
    } catch (error) {
      next(error);
    }
  };

  listInvitations = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const invitations = await this.service.listInvitations(req.tenant!.tenantId);
      res.status(200).json(buildSuccessResponse({ invitations }, String(res.locals.requestId)));
    } catch (error) {
      next(error);
    }
  };

  inviteMember = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const invitation = await this.service.inviteMember({
        tenantId: req.tenant!.tenantId,
        actorUserId: req.auth!.userId,
        actorPermissions: req.tenant!.permissions,
        dto: req.body as InviteMemberDto,
        ip: req.ip,
      });
      res.status(201).json(buildSuccessResponse({ invitation }, String(res.locals.requestId)));
    } catch (error) {
      next(error);
    }
  };

  resendInvitation = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { invitationId } = req.validatedParams as { invitationId: string };
      const invitation = await this.service.resendInvitation({
        tenantId: req.tenant!.tenantId,
        actorUserId: req.auth!.userId,
        invitationId,
        ip: req.ip,
      });
      res.status(200).json(buildSuccessResponse({ invitation }, String(res.locals.requestId)));
    } catch (error) {
      next(error);
    }
  };

  revokeInvitation = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { invitationId } = req.validatedParams as { invitationId: string };
      const invitation = await this.service.revokeInvitation({
        tenantId: req.tenant!.tenantId,
        actorUserId: req.auth!.userId,
        invitationId,
        ip: req.ip,
      });
      res.status(200).json(buildSuccessResponse({ invitation }, String(res.locals.requestId)));
    } catch (error) {
      next(error);
    }
  };

  updateMemberRole = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { membershipId } = req.validatedParams as { membershipId: string };
      const member = await this.service.updateMemberRole({
        tenantId: req.tenant!.tenantId,
        actorUserId: req.auth!.userId,
        actorPermissions: req.tenant!.permissions,
        membershipId,
        dto: req.body as UpdateMemberRoleDto,
        ip: req.ip,
      });
      res.status(200).json(buildSuccessResponse({ member }, String(res.locals.requestId)));
    } catch (error) {
      next(error);
    }
  };

  deactivateMember = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { membershipId } = req.validatedParams as { membershipId: string };
      const member = await this.service.deactivateMember({
        tenantId: req.tenant!.tenantId,
        actorUserId: req.auth!.userId,
        membershipId,
        ip: req.ip,
      });
      res.status(200).json(buildSuccessResponse({ member }, String(res.locals.requestId)));
    } catch (error) {
      next(error);
    }
  };

  inspectInvitation = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { token } = req.validatedQuery as { token: string };
      const invitation = await this.service.inspectInvitation(token);
      res.status(200).json(buildSuccessResponse({ invitation }, String(res.locals.requestId)));
    } catch (error) {
      next(error);
    }
  };

  acceptInvitation = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      let authenticatedUser: { userId: string } | null = null;
      const accessToken = req.cookies?.[ACCESS_COOKIE_NAME] as string | undefined;
      if (accessToken) {
        const payload = verifyAccessToken(accessToken, this.env.ACCESS_TOKEN_SECRET);
        if (payload) {
          const session = await this.prisma.session.findUnique({
            where: { id: payload.sid },
            select: { userId: true, revokedAt: true, expiresAt: true },
          });
          if (
            session &&
            session.userId === payload.sub &&
            session.revokedAt === null &&
            session.expiresAt > new Date()
          ) {
            authenticatedUser = { userId: payload.sub };
          }
        }
      }

      const result = await this.service.acceptInvitation({
        dto: req.body as AcceptInvitationDto,
        authenticatedUser,
        ip: req.ip,
      });
      res
        .status(200)
        .json(buildSuccessResponse({ accepted: result }, String(res.locals.requestId)));
    } catch (error) {
      next(error);
    }
  };
}
