import { Redis } from 'ioredis';
import type { DependencyCheckResult } from '@whatsapp-saas/shared-types';
import { getErrorMessage } from '@whatsapp-saas/shared-utils';

export async function checkRedisReadiness(
  redisUrl: string | undefined,
): Promise<DependencyCheckResult> {
  if (!redisUrl) {
    return { status: 'not_configured', message: 'REDIS_URL is not configured' };
  }

  const start = Date.now();
  const client = new Redis(redisUrl, {
    connectTimeout: 2000,
    maxRetriesPerRequest: 0,
    lazyConnect: true,
    retryStrategy: () => null,
  });

  // Prevent unhandled error events from crashing the process during readiness probes
  client.on('error', () => undefined);

  try {
    await client.connect();
    await client.ping();
    return { status: 'up', latencyMs: Date.now() - start };
  } catch (error) {
    return {
      status: 'down',
      latencyMs: Date.now() - start,
      message: getErrorMessage(error),
    };
  } finally {
    client.disconnect();
  }
}
