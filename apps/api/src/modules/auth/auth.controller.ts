import { randomBytes } from 'node:crypto';
import type { Request, Response } from 'express';
import type { ApiEnv } from '../../config/env.js';
import { buildSuccessResponse } from '../../common/utils/api-response.js';
import {
  ACCESS_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
} from '../../common/middleware/auth.middleware.js';
import { CSRF_COOKIE_NAME } from '../../common/middleware/csrf.middleware.js';
import { UnauthorizedError } from '../../common/errors/app-error.js';
import type { AuthService, SessionIssueResult } from './auth.service.js';

export function setAuthCookies(res: Response, tokens: SessionIssueResult, env: ApiEnv): void {
  res.cookie(ACCESS_COOKIE_NAME, tokens.accessToken, {
    httpOnly: true,
    secure: env.cookieSecure,
    sameSite: env.COOKIE_SAME_SITE,
    maxAge: env.ACCESS_TOKEN_TTL_SECONDS * 1000,
    path: '/',
  });

  res.cookie(REFRESH_COOKIE_NAME, tokens.refreshToken, {
    httpOnly: true,
    secure: env.cookieSecure,
    sameSite: env.COOKIE_SAME_SITE,
    maxAge: env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
    path: '/api/v1/auth',
  });

  res.cookie(CSRF_COOKIE_NAME, tokens.csrfToken, {
    httpOnly: false,
    secure: env.cookieSecure,
    sameSite: env.COOKIE_SAME_SITE,
    maxAge: env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
    path: '/',
  });
}

export function clearAuthCookies(res: Response, env: ApiEnv): void {
  const base = {
    secure: env.cookieSecure,
    sameSite: env.COOKIE_SAME_SITE,
  };
  res.clearCookie(ACCESS_COOKIE_NAME, { ...base, httpOnly: true, path: '/' });
  res.clearCookie(REFRESH_COOKIE_NAME, { ...base, httpOnly: true, path: '/api/v1/auth' });
  res.clearCookie(CSRF_COOKIE_NAME, { ...base, httpOnly: false, path: '/' });
}

export class AuthController {
  constructor(
    private readonly service: AuthService,
    private readonly env: ApiEnv,
  ) {}

  private requestId(res: Response): string {
    return String(res.locals.requestId ?? 'unknown');
  }

  private meta(req: Request) {
    return {
      ip: req.ip,
      userAgent: req.header('user-agent'),
    };
  }

  register = async (req: Request, res: Response): Promise<void> => {
    const result = await this.service.register(req.body, this.meta(req));
    res.status(201).json(buildSuccessResponse(result, this.requestId(res)));
  };

  verifyEmail = async (req: Request, res: Response): Promise<void> => {
    const result = await this.service.verifyEmail(req.body.token, this.meta(req));
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  resendVerification = async (req: Request, res: Response): Promise<void> => {
    const result = await this.service.resendVerification(req.body.email);
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  login = async (req: Request, res: Response): Promise<void> => {
    const { tokens, user } = await this.service.login(req.body, this.meta(req));
    setAuthCookies(res, tokens, this.env);
    res.status(200).json(buildSuccessResponse({ user }, this.requestId(res)));
  };

  csrf = async (req: Request, res: Response): Promise<void> => {
    const rotate = req.query['rotate'] === '1' || req.query['rotate'] === 'true';
    const existing = req.cookies?.[CSRF_COOKIE_NAME];
    const csrfToken =
      !rotate && typeof existing === 'string' && existing.length >= 16
        ? existing
        : randomBytes(32).toString('base64url');

    res.cookie(CSRF_COOKIE_NAME, csrfToken, {
      httpOnly: false,
      secure: this.env.cookieSecure,
      sameSite: this.env.COOKIE_SAME_SITE,
      maxAge: this.env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
      path: '/',
    });

    res.status(200).json(buildSuccessResponse({ csrfToken }, this.requestId(res)));
  };

  refresh = async (req: Request, res: Response): Promise<void> => {
    const rawRefreshToken = req.cookies?.[REFRESH_COOKIE_NAME];
    if (typeof rawRefreshToken !== 'string' || rawRefreshToken.length === 0) {
      throw new UnauthorizedError('Refresh token cookie missing', 'SESSION_INVALID');
    }

    try {
      const tokens = await this.service.refresh(rawRefreshToken, this.meta(req));
      setAuthCookies(res, tokens, this.env);
      res
        .status(200)
        .json(
          buildSuccessResponse(
            { sessionId: tokens.sessionId, activeTenantId: tokens.activeTenantId },
            this.requestId(res),
          ),
        );
    } catch (error) {
      clearAuthCookies(res, this.env);
      throw error;
    }
  };

  logout = async (req: Request, res: Response): Promise<void> => {
    await this.service.logout(req.auth!.sessionId, req.auth!.userId, this.meta(req));
    clearAuthCookies(res, this.env);
    res.status(200).json(buildSuccessResponse({ message: 'Logged out.' }, this.requestId(res)));
  };

  logoutAll = async (req: Request, res: Response): Promise<void> => {
    await this.service.logoutAll(req.auth!.userId, this.meta(req));
    clearAuthCookies(res, this.env);
    res
      .status(200)
      .json(buildSuccessResponse({ message: 'All sessions revoked.' }, this.requestId(res)));
  };

  listSessions = async (req: Request, res: Response): Promise<void> => {
    const sessions = await this.service.listSessions(req.auth!.userId, req.auth!.sessionId);
    res.status(200).json(buildSuccessResponse({ sessions }, this.requestId(res)));
  };

  revokeSession = async (req: Request, res: Response): Promise<void> => {
    const sessionId = String(req.params['sessionId']);
    await this.service.revokeSession(sessionId, req.auth!.userId, this.meta(req));
    if (sessionId === req.auth!.sessionId) {
      clearAuthCookies(res, this.env);
    }
    res
      .status(200)
      .json(buildSuccessResponse({ message: 'Session revoked.' }, this.requestId(res)));
  };

  forgotPassword = async (req: Request, res: Response): Promise<void> => {
    const result = await this.service.forgotPassword(req.body.email, this.meta(req));
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  resetPassword = async (req: Request, res: Response): Promise<void> => {
    const result = await this.service.resetPassword(req.body, this.meta(req));
    clearAuthCookies(res, this.env);
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  changePassword = async (req: Request, res: Response): Promise<void> => {
    const result = await this.service.changePassword(
      req.auth!.userId,
      req.auth!.sessionId,
      req.body,
      this.meta(req),
    );
    res.status(200).json(buildSuccessResponse(result, this.requestId(res)));
  };

  me = async (req: Request, res: Response): Promise<void> => {
    const profile = await this.service.getProfile(req.auth!.userId, req.auth!.activeTenantId);
    res.status(200).json(buildSuccessResponse({ user: profile }, this.requestId(res)));
  };
}
