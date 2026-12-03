import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { QUEUE_NAMES } from '@whatsapp-saas/shared-config';
import type { OutboundMessageJobPayload } from '@whatsapp-saas/shared-types';
import type { AppLogger } from '../../common/logger/logger.js';

export interface OutboundMessageDispatcher {
  enqueue: (payload: OutboundMessageJobPayload, options?: { jobId?: string }) => Promise<void>;
}

export function createBullMqOutboundDispatcher(
  redisUrl: string,
  logger?: AppLogger,
): {
  dispatcher: OutboundMessageDispatcher;
  close: () => Promise<void>;
} {
  const connection = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    lazyConnect: true,
    enableOfflineQueue: false,
    retryStrategy: (times) => Math.min(times * 500, 5_000),
  });
  connection.on('error', (err) => {
    logger?.warn({ errName: err.name }, 'Outbound message queue Redis connection error');
  });

  const queue = new Queue<OutboundMessageJobPayload>(QUEUE_NAMES.OUTBOUND_MESSAGES, {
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
        await queue.add('send-whatsapp-message', payload, {
          jobId: options?.jobId ?? `out-msg-${payload.messageId}`,
        });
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
