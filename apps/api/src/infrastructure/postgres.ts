import { Pool } from 'pg';
import type { DependencyCheckResult } from '@whatsapp-saas/shared-types';
import { getErrorMessage } from '@whatsapp-saas/shared-utils';

export async function checkPostgresReadiness(
  databaseUrl: string | undefined,
): Promise<DependencyCheckResult> {
  if (!databaseUrl) {
    return { status: 'not_configured', message: 'DATABASE_URL is not configured' };
  }

  const start = Date.now();
  const pool = new Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 2000,
    max: 1,
  });

  try {
    await pool.query('SELECT 1');
    return { status: 'up', latencyMs: Date.now() - start };
  } catch (error) {
    return {
      status: 'down',
      latencyMs: Date.now() - start,
      message: getErrorMessage(error),
    };
  } finally {
    await pool.end().catch(() => undefined);
  }
}
