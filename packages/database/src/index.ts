import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Logger } from 'pino';
import type { DependencyCheckResult } from '@whatsapp-saas/shared-types';
import { getErrorMessage } from '@whatsapp-saas/shared-utils';
import { PrismaClient, type Prisma } from './generated/prisma/client.js';

export * from './generated/prisma/client.js';
export { runSeed } from './seed.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

  async verifyRole(expectedRole: string): Promise<string> {
    const rows = await this.client.$queryRaw<Array<{ current_user: string }>>`
      SELECT current_user::text AS current_user
    `;
    const actualRole = rows[0]?.current_user;
    if (actualRole !== expectedRole) {
      throw new Error(
        `Unexpected PostgreSQL role: expected '${expectedRole}', got '${actualRole ?? 'unknown'}'`,
      );
    }
    return actualRole;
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

  /**
   * Executes a callback inside a PostgreSQL transaction with transaction-local
   * `app.current_tenant_id` set (`set_config(..., true)`), ensuring RLS policies
   * apply strictly to this transaction and never leak across pooled connections.
   */
  async withTenantContext<T>(
    tenantId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    if (!UUID_REGEX.test(tenantId)) {
      throw new Error('Invalid tenantId UUID for RLS context');
    }

    return this.client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
      return fn(tx);
    });
  }

  /**
   * Establishes both transaction-local `app.current_tenant_id` and `app.current_user_id`
   * for tenant membership verification and tenant-scoped user actions.
   */
  async withTenantAndUserContext<T>(
    tenantId: string,
    userId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    if (!UUID_REGEX.test(tenantId) || !UUID_REGEX.test(userId)) {
      throw new Error('Invalid tenantId or userId UUID for RLS context');
    }

    return this.client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true), set_config('app.current_user_id', ${userId}, true)`;
      return fn(tx);
    });
  }

  /**
   * Establishes transaction-local `app.current_user_id` for user-scoped queries
   * (e.g., listing one's own tenant memberships during login/profile/switching).
   */
  async withUserContext<T>(
    userId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    if (!UUID_REGEX.test(userId)) {
      throw new Error('Invalid userId UUID for RLS context');
    }

    return this.client.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.current_user_id', ${userId}, true)`;
      return fn(tx);
    });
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
