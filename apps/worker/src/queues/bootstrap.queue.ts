import { Worker, type ConnectionOptions } from 'bullmq';
import type { DatabaseService, Prisma } from '@whatsapp-saas/database';
import { QUEUE_NAMES } from '@whatsapp-saas/shared-config';
import type { WorkerLogger } from '../logger.js';

/**
 * Helper for all future tenant-scoped worker jobs: establishes transaction-local
 * PostgreSQL RLS context (`app.current_tenant_id`) from trusted stored job data.
 */
export async function runWithWorkerTenantContext<T>(
  db: DatabaseService,
  tenantId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.withTenantContext(tenantId, fn);
}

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
