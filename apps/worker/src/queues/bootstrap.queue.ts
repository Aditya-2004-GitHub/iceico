import { Worker, type ConnectionOptions } from 'bullmq';
import { QUEUE_NAMES } from '@whatsapp-saas/shared-config';
import type { WorkerLogger } from '../logger.js';

/**
 * Example foundation worker registration for Phase 1.
 * No business jobs (WhatsApp messaging, campaigns, webhooks) are registered yet.
 */
export function registerBootstrapWorker(
  connection: ConnectionOptions,
  concurrency: number,
  logger: WorkerLogger,
): Worker {
  const worker = new Worker(
    QUEUE_NAMES.BOOTSTRAP_HEALTH,
    async (job) => {
      logger.info({ jobId: job.id, queue: QUEUE_NAMES.BOOTSTRAP_HEALTH }, 'Bootstrap health check');
    },
    {
      connection,
      concurrency,
    },
  );

  worker.on('error', (err) => {
    logger.error({ err, queue: QUEUE_NAMES.BOOTSTRAP_HEALTH }, 'Worker runtime error');
  });

  return worker;
}
