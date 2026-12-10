import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createDatabaseService,
  type DatabaseService,
  MembershipStatus,
  UserStatus,
  WabaStatus,
} from '@whatsapp-saas/database';
import { parseApiEnv } from '../config/env.js';
import { createLogger } from '../common/logger/logger.js';
import { hashPassword } from '../modules/auth/auth.crypto.js';
import { encryptMetaCredential } from '../modules/meta/meta.credentials.js';
import { MetaGraphClient } from '../modules/meta/meta.client.js';
import { TemplatesRepository } from '../modules/templates/templates.repository.js';
import { TemplatesService } from '../modules/templates/templates.service.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL']!;
const appUrl = process.env['APP_DATABASE_URL']!;

describe('Template Sync Development Credential Override', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  const logger = createLogger('silent', 'tpl-override-test');
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];
  let tenantId = '';
  let userId = '';
  let wabaId = '';
  const metaWabaId = `waba-tpl-ovr-${suffix}`;
  const encSecret = 'test_encryption_secret_32_characters_long';

  beforeAll(async () => {
    adminDb = createDatabaseService({ databaseUrl: adminUrl, logger });
    appDb = createDatabaseService({ databaseUrl: appUrl, logger });
    await Promise.all([adminDb.connect(), appDb.connect()]);

    const plan = await adminDb.client.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    const role = await adminDb.client.role.findFirstOrThrow({
      where: { tenantId: null, name: 'Tenant Owner' },
    });
    const tenant = await adminDb.client.tenant.create({
      data: { name: `TplOvr ${suffix}`, slug: `tplovr-${suffix}`, planId: plan.id },
    });
    tenantId = tenant.id;
    createdTenantIds.push(tenantId);

    const user = await adminDb.client.user.create({
      data: {
        email: `tplovr-${suffix}@example.com`,
        passwordHash: await hashPassword('Password123!'),
        name: 'Tpl Override Owner',
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
      },
    });
    userId = user.id;
    createdUserIds.push(userId);

    await adminDb.client.tenantMembership.create({
      data: {
        tenantId,
        userId,
        roleId: role.id,
        status: MembershipStatus.ACTIVE,
      },
    });

    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId,
        metaWabaId,
        displayName: 'Tpl Override WABA',
        status: WabaStatus.CONNECTED,
        credentialRef: encryptMetaCredential('stale-deleted-app-token', encSecret),
      },
    });
    wabaId = waba.id;
  });

  afterAll(async () => {
    await adminDb.client.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
    await adminDb.client.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await Promise.all([adminDb.disconnect(), appDb.disconnect()]);
  });

  it('uses META_TEST_ACCESS_TOKEN override in development when META_TEST_WABA_ID matches, and ignores it in production', async () => {
    const usedTokens: string[] = [];
    const fetchMock: typeof fetch = vi.fn(async (_url, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      usedTokens.push(headers?.['Authorization'] ?? '');
      return new Response(
        JSON.stringify({
          data: [
            {
              id: `tpl-${suffix}`,
              name: `promo_${suffix}`,
              language: 'en_US',
              category: 'MARKETING',
              status: 'APPROVED',
              components: [{ type: 'BODY', text: 'Hi' }],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const metaClient = new MetaGraphClient({
      graphApiVersion: 'v27.0',
      fetchFn: fetchMock,
    });
    const repo = new TemplatesRepository(appDb);

    const devEnv = parseApiEnv({
      ...process.env,
      NODE_ENV: 'development',
      META_TOKEN_ENCRYPTION_KEY: encSecret,
      META_TEST_WABA_ID: metaWabaId,
      META_TEST_ACCESS_TOKEN: 'fresh-dev-sync-token',
    });
    const devService = new TemplatesService(repo, metaClient, devEnv, logger);
    const devRes = await devService.syncTemplates(tenantId, userId, wabaId);
    expect(devRes.fetchedCount).toBe(1);
    expect(usedTokens[0]).toBe('Bearer fresh-dev-sync-token');

    const prodEnv = parseApiEnv({
      ...process.env,
      NODE_ENV: 'production',
      ACCESS_TOKEN_SECRET: 'prod_access_secret_32_characters_minimum',
      META_TOKEN_ENCRYPTION_KEY: encSecret,
      META_TEST_WABA_ID: metaWabaId,
      META_TEST_ACCESS_TOKEN: 'fresh-dev-sync-token',
    });
    const prodService = new TemplatesService(repo, metaClient, prodEnv, logger);
    await prodService.syncTemplates(tenantId, userId, wabaId);
    expect(usedTokens[1]).toBe('Bearer stale-deleted-app-token');
  });
});
