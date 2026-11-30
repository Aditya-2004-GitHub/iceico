import type { Request, Response } from 'express';
import type { ApiEnv } from '../../config/env.js';
import { buildSuccessResponse } from '../../common/utils/api-response.js';
import { ACCESS_COOKIE_NAME } from '../../common/middleware/auth.middleware.js';
import type { TenantsService } from './tenants.service.js';

export class TenantsController {
  constructor(
    private readonly service: TenantsService,
    private readonly env: ApiEnv,
  ) {}

  private requestId(res: Response): string {
    return String(res.locals.requestId ?? 'unknown');
  }

  memberships = async (req: Request, res: Response): Promise<void> => {
    const memberships = await this.service.getMemberships(req.auth!.userId);
    res.status(200).json(buildSuccessResponse({ memberships }, this.requestId(res)));
  };

  switchTenant = async (req: Request, res: Response): Promise<void> => {
    const result = await this.service.switchTenant(
      req.auth!.userId,
      req.auth!.sessionId,
      req.auth!.isPlatformAdmin,
      req.body.tenantId,
      req.ip,
    );

    res.cookie(ACCESS_COOKIE_NAME, result.accessToken, {
      httpOnly: true,
      secure: this.env.cookieSecure,
      sameSite: this.env.COOKIE_SAME_SITE,
      maxAge: this.env.ACCESS_TOKEN_TTL_SECONDS * 1000,
      path: '/',
    });

    res
      .status(200)
      .json(buildSuccessResponse({ activeTenant: result.activeTenant }, this.requestId(res)));
  };
}
