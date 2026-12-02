import 'express-serve-static-core';
import type { Prisma } from '@whatsapp-saas/database';

export interface AuthenticatedUserContext {
  userId: string;
  sessionId: string;
  activeTenantId: string | null;
  isPlatformAdmin: boolean;
}

export interface TenantRequestContext {
  tenantId: string;
  membershipId: string;
  roleId: string;
  roleName: string;
  permissions: Set<string>;
}

export interface TenantDatabaseRunner {
  run: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
}

declare module 'express-serve-static-core' {
  interface Request {
    auth?: AuthenticatedUserContext;
    tenant?: TenantRequestContext;
    tenantDb?: TenantDatabaseRunner;
    rawBody?: Buffer;
    validatedQuery?: unknown;
    validatedParams?: unknown;
  }
}
