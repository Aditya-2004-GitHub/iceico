import { Router, type Request, type Response } from 'express';
import type {
  ApiRootPayload,
  DependencyCheckResult,
  HealthPayload,
  ReadinessPayload,
} from '@whatsapp-saas/shared-types';
import type { ApiEnv } from '../config/env.js';
import { buildSuccessResponse } from '../common/utils/api-response.js';
import { checkPostgresReadiness } from '../infrastructure/postgres.js';
import { checkRedisReadiness } from '../infrastructure/redis.js';

export interface ReadinessChecker {
  checkPostgres: (url: string | undefined) => Promise<DependencyCheckResult>;
  checkRedis: (url: string | undefined) => Promise<DependencyCheckResult>;
}

const defaultReadinessChecker: ReadinessChecker = {
  checkPostgres: checkPostgresReadiness,
  checkRedis: checkRedisReadiness,
};

export function createV1Router(
  env: ApiEnv,
  checker: ReadinessChecker = defaultReadinessChecker,
): Router {
  const router = Router();

  router.get('/', (_req: Request, res: Response) => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const payload: ApiRootPayload = {
      name: 'WhatsApp SaaS Platform API',
      version: '1.0.0',
      status: 'running',
      documentation: '/docs/API_SPECIFICATION.yaml',
    };
    res.status(200).json(buildSuccessResponse(payload, requestId));
  });

  router.get('/health', (_req: Request, res: Response) => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const payload: HealthPayload = {
      status: 'ok',
      service: 'whatsapp-saas-api',
      environment: env.NODE_ENV,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
    res.status(200).json(buildSuccessResponse(payload, requestId));
  });

  router.get('/ready', async (_req: Request, res: Response) => {
    const requestId = String(res.locals.requestId ?? 'unknown');
    const [postgres, redis] = await Promise.all([
      checker.checkPostgres(env.DATABASE_URL),
      checker.checkRedis(env.REDIS_URL),
    ]);

    const isReady = postgres.status === 'up' && redis.status === 'up';
    const payload: ReadinessPayload = {
      status: isReady ? 'ready' : 'not_ready',
      service: 'whatsapp-saas-api',
      timestamp: new Date().toISOString(),
      dependencies: { postgres, redis },
    };

    res.status(isReady ? 200 : 503).json(buildSuccessResponse(payload, requestId));
  });

  return router;
}
