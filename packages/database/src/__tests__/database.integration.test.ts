import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

if (!process.env['DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}
import {
  createDatabaseService,
  type DatabaseService,
  runSeed,
  WabaStatus,
  PhoneNumberStatus,
  ConsentStatus,
} from '../index.js';

const EXPECTED_TABLES = [
  'tenants',
  'users',
  'tenant_memberships',
  'roles',
  'permissions',
  'role_permissions',
  'plans',
  'subscriptions',
  'usage_records',
  'whatsapp_business_accounts',
  'phone_numbers',
  'message_templates',
  'contacts',
  'contact_groups',
  'contact_group_members',
  'consent_records',
  'conversations',
  'messages',
  'message_events',
  'campaigns',
  'campaign_recipients',
  'webhook_endpoints',
  'webhook_deliveries',
  'webhook_events',
  'api_keys',
  'audit_logs',
  'idempotency_keys',
  'outbox_events',
];

const databaseUrl = process.env['DATABASE_URL'];
if (!databaseUrl) {
  throw new Error('DATABASE_URL is required to run database integration tests');
}

describe('PostgreSQL & Prisma Database Integration', () => {
  let db: DatabaseService;
  const runSuffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    db = createDatabaseService({ databaseUrl: databaseUrl! });
    await db.connect();
  });

  afterAll(async () => {
    if (createdTenantIds.length > 0) {
      await db.client.tenant.deleteMany({
        where: { id: { in: createdTenantIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await db.client.user.deleteMany({
        where: { id: { in: createdUserIds } },
      });
    }
    await db.disconnect();
  });

  it('connects and reports healthy database status', async () => {
    const health = await db.checkHealth();
    expect(health.status).toBe('up');
    expect(typeof health.latencyMs).toBe('number');
  });

  it('has all 28 planned core tables migrated', async () => {
    const rows = await db.client.$queryRaw<Array<{ table_name: string }>>`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    `;
    const names = new Set(rows.map((r) => r.table_name));
    for (const table of EXPECTED_TABLES) {
      expect(names.has(table)).toBe(true);
    }
  });

  it('creates tenant-owned records and enforces uniqueness & composite cross-tenant FKs', async () => {
    const tenantA = await db.client.tenant.create({
      data: { name: 'Test Tenant A', slug: `test-a-${runSuffix}` },
    });
    const tenantB = await db.client.tenant.create({
      data: { name: 'Test Tenant B', slug: `test-b-${runSuffix}` },
    });
    createdTenantIds.push(tenantA.id, tenantB.id);

    // Duplicate tenant slug rejected
    await expect(
      db.client.tenant.create({
        data: { name: 'Duplicate Slug', slug: `test-a-${runSuffix}` },
      }),
    ).rejects.toThrow();

    // Case-insensitive unique user email enforced by custom SQL index
    const user = await db.client.user.create({
      data: {
        email: `TestUser-${runSuffix}@Example.com`,
        passwordHash: '$argon2id$test-placeholder',
        name: 'Test User',
      },
    });
    createdUserIds.push(user.id);

    await expect(
      db.client.user.create({
        data: {
          email: `testuser-${runSuffix}@example.com`,
          passwordHash: '$argon2id$test-placeholder',
          name: 'Duplicate Email Case',
        },
      }),
    ).rejects.toThrow();

    // Tenant A WABA + PhoneNumber + Contact
    const wabaA = await db.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenantA.id,
        metaWabaId: `waba_a_${runSuffix}`,
        displayName: 'WABA A',
        status: WabaStatus.CONNECTED,
      },
    });

    const phoneA = await db.client.phoneNumber.create({
      data: {
        tenantId: tenantA.id,
        wabaId: wabaA.id,
        metaPhoneNumberId: `pn_a_${runSuffix}`,
        displayPhoneNumber: '+919999000001',
        status: PhoneNumberStatus.CONNECTED,
      },
    });

    const contactB = await db.client.contact.create({
      data: {
        tenantId: tenantB.id,
        phoneE164: '+919999000002',
        name: 'Contact B',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });

    // Cross-tenant FK test: Tenant B's phone number CANNOT reference Tenant A's WABA
    await expect(
      db.client.phoneNumber.create({
        data: {
          tenantId: tenantB.id,
          wabaId: wabaA.id,
          metaPhoneNumberId: `pn_cross_${runSuffix}`,
          displayPhoneNumber: '+919999000003',
        },
      }),
    ).rejects.toThrow();

    // Cross-tenant FK test: Tenant A's conversation CANNOT reference Tenant B's contact
    await expect(
      db.client.conversation.create({
        data: {
          tenantId: tenantA.id,
          phoneNumberId: phoneA.id,
          contactId: contactB.id,
        },
      }),
    ).rejects.toThrow();

    // Cascade delete: deleting Tenant A removes its WABA and PhoneNumber
    await db.client.tenant.delete({ where: { id: tenantA.id } });
    const remainingWaba = await db.client.whatsappBusinessAccount.findUnique({
      where: { id: wabaA.id },
    });
    expect(remainingWaba).toBeNull();
  });

  it('executes development seed idempotently', async () => {
    await runSeed(db.client);
    const firstCount = await db.client.tenant.count({
      where: { slug: { in: ['acme-corp', 'globex-retail'] } },
    });
    await runSeed(db.client);
    const secondCount = await db.client.tenant.count({
      where: { slug: { in: ['acme-corp', 'globex-retail'] } },
    });

    expect(firstCount).toBe(2);
    expect(secondCount).toBe(2);
  });

  it('persists credential_ref values longer than 255 characters in whatsapp_business_accounts', async () => {
    const plan = await db.client.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    const tenant = await db.client.tenant.create({
      data: {
        name: `Long Cred Tenant ${runSuffix}`,
        slug: `long-cred-${runSuffix}`,
        planId: plan.id,
      },
    });
    createdTenantIds.push(tenant.id);

    const longCredentialRef = `enc:v1:${'a'.repeat(16)}.${'b'.repeat(22)}.${'c'.repeat(390)}`;
    expect(longCredentialRef.length).toBeGreaterThan(255);

    const waba = await db.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenant.id,
        metaWabaId: `waba_text_${runSuffix}`,
        displayName: 'Text Credential WABA',
        status: WabaStatus.CONNECTED,
        credentialRef: longCredentialRef,
      },
    });

    const fetched = await db.client.whatsappBusinessAccount.findUniqueOrThrow({
      where: { id: waba.id },
    });
    expect(fetched.credentialRef).toBe(longCredentialRef);
  });
});
