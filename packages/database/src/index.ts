import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Logger } from 'pino';
import type { DependencyCheckResult } from '@whatsapp-saas/shared-types';
import { getErrorMessage } from '@whatsapp-saas/shared-utils';
import { PrismaClient } from './generated/prisma/client.js';

export * from './generated/prisma/client.js';
export { runSeed } from './seed.js';

export interface DatabaseServiceOptions {
  databaseUrl: string;
  logger?: Logger;
  maxPoolSize?: number;
  connectionTimeoutMillis?: number;
}

export class DatabaseService {
  public readonly pool: Pool;
  public readonly client: PrismaClient;
  private readonly logger?: Logger;
  private connected = false;

  constructor(options: DatabaseServiceOptions) {
    this.logger = options.logger;
    this.pool = new Pool({
      connectionString: options.databaseUrl,
      max: options.maxPoolSize ?? 10,
      connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5000,
    });

    this.pool.on('error', (err) => {
      this.logger?.error(
        { err: { name: err.name, message: err.message } },
        'PostgreSQL pool error',
      );
    });

    const adapter = new PrismaPg(this.pool);
    this.client = new PrismaClient({ adapter });
  }

  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }
    await this.client.$connect();
    await this.client.$queryRaw`SELECT 1`;
    this.connected = true;
    this.logger?.info('PostgreSQL database connection established');
  }

  async disconnect(): Promise<void> {
    await this.client.$disconnect();
    await this.pool.end();
    this.connected = false;
    this.logger?.info('PostgreSQL database connection closed');
  }

  async checkHealth(): Promise<DependencyCheckResult> {
    const start = Date.now();
    try {
      await this.client.$queryRaw`SELECT 1`;
      return { status: 'up', latencyMs: Date.now() - start };
    } catch (error) {
      return {
        status: 'down',
        latencyMs: Date.now() - start,
        message: getErrorMessage(error),
      };
    }
  }
}

declare global {
  var __whatsappSaasDatabaseService: DatabaseService | undefined;
}

export function createDatabaseService(options: DatabaseServiceOptions): DatabaseService {
  return new DatabaseService(options);
}

export function getSharedDatabaseService(options: DatabaseServiceOptions): DatabaseService {
  if (process.env['NODE_ENV'] !== 'production') {
    if (!globalThis.__whatsappSaasDatabaseService) {
      globalThis.__whatsappSaasDatabaseService = new DatabaseService(options);
    }
    return globalThis.__whatsappSaasDatabaseService;
  }
  return new DatabaseService(options);
}

export async function checkPostgresReadiness(
  databaseUrl: string | undefined,
  logger?: Logger,
): Promise<DependencyCheckResult> {
  if (!databaseUrl) {
    return { status: 'not_configured', message: 'DATABASE_URL is not configured' };
  }

  const db = new DatabaseService({
    databaseUrl,
    logger,
    maxPoolSize: 1,
    connectionTimeoutMillis: 2000,
  });

  try {
    return await db.checkHealth();
  } finally {
    await db.disconnect().catch(() => undefined);
  }
}
