import { Router } from 'express';
import type { DatabaseService, PrismaClient } from '@whatsapp-saas/database';
import type { ApiEnv } from '../../config/env.js';
import type { AppLogger } from '../../common/logger/logger.js';
import type { MailAdapter } from '../../infrastructure/mail/mail.adapter.js';
import { createApiRateLimiter } from '../../common/middleware/rate-limit.middleware.js';
import { validateBody } from '../../common/middleware/validate.middleware.js';
import { requireCsrf } from '../../common/middleware/csrf.middleware.js';
import { createRequireAuthMiddleware } from '../../common/middleware/auth.middleware.js';
import { AuthRepository } from './auth.repository.js';
import { AuthService } from './auth.service.js';
import { AuthController } from './auth.controller.js';
import {
  changePasswordSchema,
  forgotPasswordSchema,
  loginSchema,
  registerSchema,
  resendVerificationSchema,
  resetPasswordSchema,
  verifyEmailSchema,
} from './auth.schema.js';

export function createAuthRouter(
  prisma: PrismaClient,
  mail: MailAdapter,
  env: ApiEnv,
  logger?: AppLogger,
  db?: DatabaseService,
  authAuditDb?: DatabaseService,
): Router {
  const router = Router();
  const repo = new AuthRepository(prisma, db, authAuditDb);
  const service = new AuthService(repo, mail, env, logger);
  const controller = new AuthController(service, env);
  const requireAuth = createRequireAuthMiddleware(prisma, env);
  const authLimiter = createApiRateLimiter(
    env.AUTH_RATE_LIMIT_WINDOW_MS,
    env.AUTH_RATE_LIMIT_MAX_REQUESTS,
  );

  // Public auth endpoints (rate-limited)
  router.get('/csrf', authLimiter, controller.csrf);
  router.post('/register', authLimiter, validateBody(registerSchema), controller.register);
  router.post('/login', authLimiter, validateBody(loginSchema), controller.login);
  router.post(
    '/verify-email',
    authLimiter,
    validateBody(verifyEmailSchema),
    controller.verifyEmail,
  );
  router.post(
    '/resend-verification',
    authLimiter,
    validateBody(resendVerificationSchema),
    controller.resendVerification,
  );
  router.post(
    '/forgot-password',
    authLimiter,
    validateBody(forgotPasswordSchema),
    controller.forgotPassword,
  );
  router.post(
    '/reset-password',
    authLimiter,
    validateBody(resetPasswordSchema),
    controller.resetPassword,
  );

  // Cookie-authenticated + CSRF-protected endpoints
  router.post('/refresh', authLimiter, requireCsrf, controller.refresh);
  router.post('/logout', requireAuth, requireCsrf, controller.logout);
  router.get('/me', requireAuth, controller.me);
  router.patch(
    '/change-password',
    requireAuth,
    requireCsrf,
    validateBody(changePasswordSchema),
    controller.changePassword,
  );
  router.get('/sessions', requireAuth, controller.listSessions);
  router.delete('/sessions/:sessionId', requireAuth, requireCsrf, controller.revokeSession);
  router.delete('/sessions', requireAuth, requireCsrf, controller.logoutAll);

  return router;
}
