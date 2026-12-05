import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { QUEUE_NAMES } from '@whatsapp-saas/shared-config';
import type { CampaignDispatchJobPayload } from '@whatsapp-saas/shared-types';
import type { AppLogger } from '../../common/logger/logger.js';

export interface CampaignDispatchDispatcher {
  enqueue: (payload: CampaignDispatchJobPayload, options?: { jobId?: string }) => Promise<void>;
}

export function buildCampaignDispatchJobId(
  campaignId: string,
  dispatchGeneration: number,
  cursorId?: string | null,
): string {
  const suffix = cursorId ? `after-${cursorId}` : 'start';
  return `camp-dispatch-${campaignId}-gen-${dispatchGeneration}-${suffix}`;
}

export function createBullMqCampaignDispatchDispatcher(
  redisUrl: string,
  logger?: AppLogger,
): {
  dispatcher: CampaignDispatchDispatcher;
  close: () => Promise<void>;
} {
  const connection = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    lazyConnect: true,
    enableOfflineQueue: false,
    retryStrategy: (times) => Math.min(times * 500, 5_000),
  });
  connection.on('error', (err) => {
    logger?.warn({ errName: err.name }, 'Campaign dispatch queue Redis connection error');
  });

  const queue = new Queue<CampaignDispatchJobPayload>(QUEUE_NAMES.CAMPAIGN_DISPATCH, {
    connection: connection as unknown as import('bullmq').ConnectionOptions,
    defaultJobOptions: {
      attempts: 5,
      backoff: {
        type: 'exponential',
        delay: 2_000,
      },
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    },
  });

  return {
    dispatcher: {
      enqueue: async (payload, options) => {
        if (connection.status === 'wait') {
          await connection.connect();
        }
        const jobId =
          options?.jobId ??
          buildCampaignDispatchJobId(
            payload.campaignId,
            payload.dispatchGeneration,
            payload.cursorId,
          );
        await queue.add('dispatch-campaign', payload, { jobId });
      },
    },
    close: async () => {
      await queue.close();
      await connection.quit().catch(() => {
        connection.disconnect();
      });
    },
  };
}
