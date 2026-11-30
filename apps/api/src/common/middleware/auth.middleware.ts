import type { NextFunction, Request, Response } from 'express';
import { type PrismaClient, UserStatus } from '@whatsapp-saas/database';
import type { ApiEnv } from '../../config/env.js';
import { UnauthorizedError } from '../errors/app-error.js';
import { verifyAccessToken } from '../../modules/auth/auth.crypto.js';

export const ACCESS_COOKIE_NAME = 'wa_access';
export const REFRESH_COOKIE_NAME = 'wa_refresh';

export function createRequireAuthMiddleware(prisma: PrismaClient, env: ApiEnv) {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const token = req.cookies?.[ACCESS_COOKIE_NAME];
      if (typeof token !== 'string' || token.length === 0) {
        next(new UnauthorizedError('Authentication required'));
        return;
      }

      const payload = verifyAccessToken(token, env.ACCESS_TOKEN_SECRET);
      if (!payload) {
        next(new UnauthorizedError('Invalid or expired access token'));
        return;
      }

      const session = await prisma.session.findUnique({
        where: { id: payload.sid },
        include: {
          user: {
            select: {
              id: true,
              status: true,
              isPlatformAdmin: true,
              deletedAt: true,
            },
          },
        },
      });

      if (
        !session ||
        session.userId !== payload.sub ||
        session.revokedAt !== null ||
        session.expiresAt <= new Date()
      ) {
        next(new UnauthorizedError('Session is expired or revoked', 'SESSION_INVALID'));
        return;
      }

      if (payload.tid !== session.activeTenantId) {
        next(
          new UnauthorizedError(
            'Access token tenant claim is stale; refresh or re-authenticate',
            'SESSION_STALE',
          ),
        );
        return;
      }

      if (session.user.deletedAt !== null || session.user.status !== UserStatus.ACTIVE) {
        next(new UnauthorizedError('Account is not active', 'ACCOUNT_INACTIVE'));
        return;
      }

      req.auth = {
        userId: session.user.id,
        sessionId: session.id,
        activeTenantId: session.activeTenantId,
        isPlatformAdmin: session.user.isPlatformAdmin,
      };

      next();
    } catch (error) {
      next(error);
    }
  };
}
