import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ConsentStatus,
  createDatabaseService,
  type DatabaseService,
  MembershipStatus,
  PhoneNumberStatus,
  WabaStatus,
} from '../index.js';

if (
  !process.env['DATABASE_URL'] ||
  !process.env['APP_DATABASE_URL'] ||
  !process.env['AUTH_DATABASE_URL'] ||
  !process.env['INGEST_DATABASE_URL'] ||
  !process.env['PLATFORM_ADMIN_DATABASE_URL']
) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];
const authUrl = process.env['AUTH_DATABASE_URL'];
const ingestUrl = process.env['INGEST_DATABASE_URL'];
const platformAdminUrl = process.env['PLATFORM_ADMIN_DATABASE_URL'];

if (!adminUrl || !appUrl || !authUrl || !ingestUrl || !platformAdminUrl) {
  throw new Error(
    'DATABASE_URL, APP_DATABASE_URL, AUTH_DATABASE_URL, INGEST_DATABASE_URL, and PLATFORM_ADMIN_DATABASE_URL are required for RLS integration tests',
  );
}

describe('PostgreSQL Row-Level Security (RLS), Privileged Roles & Concurrency Integrity', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let workerAppDb: DatabaseService;
  let authAuditDb: DatabaseService;
  let ingestDb: DatabaseService;
  let platformAdminDb: DatabaseService;
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl, maxPoolSize: 2 });
    workerAppDb = createDatabaseService({ databaseUrl: appUrl, maxPoolSize: 2 });
    authAuditDb = createDatabaseService({ databaseUrl: authUrl, maxPoolSize: 1 });
    ingestDb = createDatabaseService({ databaseUrl: ingestUrl, maxPoolSize: 1 });
    platformAdminDb = createDatabaseService({ databaseUrl: platformAdminUrl, maxPoolSize: 1 });
    await Promise.all([
      adminDb.connect(),
      appDb.connect(),
      workerAppDb.connect(),
      authAuditDb.connect(),
      ingestDb.connect(),
      platformAdminDb.connect(),
    ]);
  });

  afterAll(async () => {
    if (createdTenantIds.length > 0) {
      await adminDb.client.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
    }
    if (createdUserIds.length > 0) {
      await adminDb.client.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await Promise.all([
      platformAdminDb.disconnect(),
      ingestDb.disconnect(),
      authAuditDb.disconnect(),
      workerAppDb.disconnect(),
      appDb.disconnect(),
      adminDb.disconnect(),
    ]);
  });

  it('verifies app_user is restricted, owns no tables, cannot SET ROLE, and cannot forge app.current_scope', async () => {
    const roleRows = await appDb.client.$queryRaw<
      Array<{
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
        current_user: string;
      }>
    >`
      SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, current_user::text
      FROM pg_roles
      WHERE rolname = current_user
    `;
    expect(roleRows[0]?.current_user).toBe('app_user');
    expect(roleRows[0]?.rolsuper).toBe(false);
    expect(roleRows[0]?.rolbypassrls).toBe(false);
    expect(roleRows[0]?.rolcreaterole).toBe(false);
    expect(roleRows[0]?.rolcreatedb).toBe(false);

    // app_user must not own any tables in public schema
    const ownedTables = await appDb.client.$queryRaw<Array<{ tablename: string }>>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tableowner = 'app_user'
    `;
    expect(ownedTables).toHaveLength(0);

    // app_user role verification passes for app_user and rejects wrong role expectations
    expect(await appDb.verifyRole('app_user')).toBe('app_user');
    await expect(appDb.verifyRole('platform_admin_user')).rejects.toThrow(
      "Unexpected PostgreSQL role: expected 'platform_admin_user', got 'app_user'",
    );

    // app_user cannot escalate via SET ROLE to any privileged role
    await expect(appDb.client.$executeRaw`SET ROLE platform_admin_user`).rejects.toThrow();
    await expect(appDb.client.$executeRaw`SET ROLE auth_system_user`).rejects.toThrow();
    await expect(appDb.client.$executeRaw`SET ROLE webhook_ingest_user`).rejects.toThrow();

    // Even if app_user sets app.current_scope = 'platform_admin', RLS ignores it completely
    await expect(
      appDb.client.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_scope', 'platform_admin', true)`;
        await tx.webhookEvent.create({
          data: {
            tenantId: null,
            provider: 'meta',
            eventKey: `forged_scope_${suffix}`,
            payloadJson: {},
          },
        });
      }),
    ).rejects.toThrow();
  });

  it('enforces RLS across business tables, rollbacks, pooled reuse, concurrent tx, and worker access', async () => {
    const tenantA = await adminDb.client.tenant.create({
      data: { name: 'RLS Tenant A', slug: `rls-a-${suffix}` },
    });
    const tenantB = await adminDb.client.tenant.create({
      data: { name: 'RLS Tenant B', slug: `rls-b-${suffix}` },
    });
    createdTenantIds.push(tenantA.id, tenantB.id);

    const contactA = await appDb.withTenantContext(tenantA.id, async (tx) => {
      const waba = await tx.whatsappBusinessAccount.create({
        data: {
          tenantId: tenantA.id,
          metaWabaId: `rls_waba_a_${suffix}`,
          displayName: 'WABA A',
          status: WabaStatus.CONNECTED,
        },
      });
      await tx.phoneNumber.create({
        data: {
          tenantId: tenantA.id,
          wabaId: waba.id,
          metaPhoneNumberId: `rls_pn_a_${suffix}`,
          displayPhoneNumber: '+919800000011',
          status: PhoneNumberStatus.CONNECTED,
        },
      });
      await tx.apiKey.create({
        data: {
          tenantId: tenantA.id,
          name: 'Key A',
          keyPrefix: 'wa_a',
          keyHash: `hash_a_${suffix}`,
        },
      });
      return tx.contact.create({
        data: {
          tenantId: tenantA.id,
          phoneE164: '+919800000001',
          name: 'Tenant A Contact',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      });
    });

    const contactB = await appDb.withTenantContext(tenantB.id, async (tx) => {
      await tx.apiKey.create({
        data: {
          tenantId: tenantB.id,
          name: 'Key B',
          keyPrefix: 'wa_b',
          keyHash: `hash_b_${suffix}`,
        },
      });
      return tx.contact.create({
        data: {
          tenantId: tenantB.id,
          phoneE164: '+919800000002',
          name: 'Tenant B Contact',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      });
    });

    expect(
      await appDb.client.contact.findMany({ where: { id: { in: [contactA.id, contactB.id] } } }),
    ).toHaveLength(0);

    const tenantAContacts = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.contact.findMany({ where: { id: { in: [contactA.id, contactB.id] } } }),
    );
    expect(tenantAContacts).toHaveLength(1);
    expect(tenantAContacts[0]?.id).toBe(contactA.id);

    expect(
      (
        await appDb.withTenantContext(tenantA.id, (tx) =>
          tx.contact.updateMany({ where: { id: contactB.id }, data: { name: 'Tampered' } }),
        )
      ).count,
    ).toBe(0);

    expect(
      (
        await appDb.withTenantContext(tenantA.id, (tx) =>
          tx.contact.deleteMany({ where: { id: contactB.id } }),
        )
      ).count,
    ).toBe(0);

    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.contact.create({
          data: {
            tenantId: tenantB.id,
            phoneE164: '+919800000099',
            name: 'Cross Tenant Insert',
          },
        }),
      ),
    ).rejects.toThrow();

    // Rollback clears tenant context
    await expect(
      appDb.withTenantContext(tenantA.id, async (tx) => {
        await tx.contact.findMany();
        throw new Error('Simulated rollback');
      }),
    ).rejects.toThrow('Simulated rollback');

    expect(
      await appDb.client.contact.findMany({ where: { id: { in: [contactA.id, contactB.id] } } }),
    ).toHaveLength(0);

    // Concurrent tenant transactions remain isolated
    const [concurrentA, concurrentB] = await Promise.all([
      workerAppDb.withTenantContext(tenantA.id, (tx) =>
        tx.apiKey.findMany({
          where: { keyHash: { in: [`hash_a_${suffix}`, `hash_b_${suffix}`] } },
        }),
      ),
      workerAppDb.withTenantContext(tenantB.id, (tx) =>
        tx.apiKey.findMany({
          where: { keyHash: { in: [`hash_a_${suffix}`, `hash_b_${suffix}`] } },
        }),
      ),
    ]);
    expect(concurrentA).toHaveLength(1);
    expect(concurrentA[0]?.tenantId).toBe(tenantA.id);
    expect(concurrentB).toHaveLength(1);
    expect(concurrentB[0]?.tenantId).toBe(tenantB.id);
  });

  it('enforces role/membership isolation, blocks non-system global roles, and serializes concurrent role reassignment', async () => {
    const tenantA = await adminDb.client.tenant.create({
      data: { name: 'RBAC Tenant A', slug: `rbac-a-${suffix}` },
    });
    const tenantB = await adminDb.client.tenant.create({
      data: { name: 'RBAC Tenant B', slug: `rbac-b-${suffix}` },
    });
    createdTenantIds.push(tenantA.id, tenantB.id);

    const userA = await adminDb.client.user.create({
      data: { email: `rls-user-a-${suffix}@example.com`, passwordHash: 'x', name: 'User A' },
    });
    const userB = await adminDb.client.user.create({
      data: { email: `rls-user-b-${suffix}@example.com`, passwordHash: 'x', name: 'User B' },
    });
    createdUserIds.push(userA.id, userB.id);

    const systemAgentRole = await adminDb.client.role.findFirstOrThrow({
      where: { tenantId: null, name: 'Agent', isSystem: true },
    });

    // Global non-system role (tenantId=null, isSystem=false) cannot be assigned
    const nonSystemGlobalRole = await adminDb.client.role.create({
      data: { tenantId: null, name: `NonSystemGlobal-${suffix}`, isSystem: false },
    });
    await expect(
      adminDb.client.tenantMembership.create({
        data: {
          tenantId: tenantA.id,
          userId: userA.id,
          roleId: nonSystemGlobalRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
    ).rejects.toThrow(/Global non-system role/);
    await adminDb.client.role.delete({ where: { id: nonSystemGlobalRole.id } });

    // Tenant A custom role
    const roleA = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.role.create({
        data: { tenantId: tenantA.id, name: `ConcurrentRoleA-${suffix}`, isSystem: false },
      }),
    );

    // Concurrent role reassignment vs membership insertion test:
    // Tx 1 inserts a membership in Tenant A using roleA (acquiring FOR SHARE on roleA) and holds briefly.
    // Tx 2 concurrently attempts to convert roleA into a Tenant B role (or global role).
    // FOR SHARE serializes Tx 2 until Tx 1 commits, and then prevent_role_tenant_reassignment_violation rejects Tx 2!
    const tx1 = adminDb.client.$transaction(async (tx) => {
      const m = await tx.tenantMembership.create({
        data: {
          tenantId: tenantA.id,
          userId: userA.id,
          roleId: roleA.id,
          status: MembershipStatus.ACTIVE,
        },
      });
      await new Promise((r) => setTimeout(r, 150));
      return m;
    });

    const tx2 = (async () => {
      await new Promise((r) => setTimeout(r, 30));
      return adminDb.client.role.update({
        where: { id: roleA.id },
        data: { tenantId: null, isSystem: false },
      });
    })();

    const [res1, res2] = await Promise.allSettled([tx1, tx2]);
    expect(res1.status).toBe('fulfilled');
    expect(res2.status).toBe('rejected');

    // Global system role can be assigned legitimately
    const memB = await appDb.withTenantContext(tenantB.id, (tx) =>
      tx.tenantMembership.create({
        data: {
          tenantId: tenantB.id,
          userId: userB.id,
          roleId: systemAgentRole.id,
          status: MembershipStatus.ACTIVE,
        },
      }),
    );
    expect(memB.roleId).toBe(systemAgentRole.id);
  });

  it('enforces strict audit_logs actor/tenant validation and dedicated auth_system_user / platform_admin_user roles', async () => {
    const tenantA = await adminDb.client.tenant.create({
      data: { name: 'Audit Tenant A', slug: `audit-a-${suffix}` },
    });
    const tenantB = await adminDb.client.tenant.create({
      data: { name: 'Audit Tenant B', slug: `audit-b-${suffix}` },
    });
    createdTenantIds.push(tenantA.id, tenantB.id);

    const userA = await adminDb.client.user.create({
      data: { email: `audit-a-${suffix}@example.com`, passwordHash: 'x', name: 'Audit User A' },
    });
    const userB = await adminDb.client.user.create({
      data: { email: `audit-b-${suffix}@example.com`, passwordHash: 'x', name: 'Audit User B' },
    });
    createdUserIds.push(userA.id, userB.id);

    // 1. Tenant A cannot insert an audit record for Tenant B
    await expect(
      appDb.withTenantAndUserContext(tenantA.id, userA.id, (tx) =>
        tx.auditLog.create({
          data: {
            tenantId: tenantB.id,
            actorUserId: userA.id,
            action: 'illegal.cross_tenant',
            resourceType: 'contact',
          },
        }),
      ),
    ).rejects.toThrow();

    // 2. Tenant A cannot insert a platform-level (tenantId = null) audit record
    await expect(
      appDb.withTenantAndUserContext(tenantA.id, userA.id, async (tx) => {
        await tx.$executeRaw`
          INSERT INTO "audit_logs" ("id", "tenant_id", "actor_user_id", "action", "resource_type")
          VALUES (gen_random_uuid(), NULL, ${userA.id}::uuid, 'illegal.platform', 'system')
        `;
      }),
    ).rejects.toThrow();

    // 3. Tenant A cannot impersonate another actor (actorUserId != current_user_id)
    await expect(
      appDb.withTenantAndUserContext(tenantA.id, userA.id, (tx) =>
        tx.auditLog.create({
          data: {
            tenantId: tenantA.id,
            actorUserId: userB.id,
            action: 'illegal.impersonation',
            resourceType: 'contact',
          },
        }),
      ),
    ).rejects.toThrow();

    // 4. Valid tenant audit insert succeeds when tenantId and actorUserId match context
    const tenantAudit = await appDb.withTenantAndUserContext(tenantA.id, userA.id, (tx) =>
      tx.auditLog.create({
        data: {
          tenantId: tenantA.id,
          actorUserId: userA.id,
          action: `tenantA.valid.${suffix}`,
          resourceType: 'contact',
        },
      }),
    );

    // 5. Dedicated auth_system_user inserts global auth audit (tenantId = null), cannot SELECT audit_logs
    await authAuditDb.client.$executeRaw`
      INSERT INTO "audit_logs" ("id", "tenant_id", "actor_user_id", "action", "resource_type")
      VALUES (gen_random_uuid(), NULL, ${userA.id}::uuid, ${`auth.system.${suffix}`}, 'user')
    `;
    await expect(authAuditDb.client.auditLog.findMany()).rejects.toThrow();

    // 6. Dedicated platform_admin_user inserts & reads platform audit records
    const platformAudit = await platformAdminDb.client.auditLog.create({
      data: {
        tenantId: null,
        action: `platform.admin.${suffix}`,
        resourceType: 'system',
      },
    });

    // Tenant A cannot read platform audit records
    const visibleToA = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.auditLog.findMany({ where: { id: { in: [platformAudit.id, tenantAudit.id] } } }),
    );
    expect(visibleToA.map((a) => a.id)).toEqual([tenantAudit.id]);

    // Platform admin can read both
    const visibleToAdmin = await platformAdminDb.client.auditLog.findMany({
      where: { id: { in: [platformAudit.id, tenantAudit.id] } },
    });
    expect(visibleToAdmin).toHaveLength(2);

    // 7. Dedicated webhook_ingest_user handles unassigned & assigned webhook_events; app_user cannot
    const unassignedEvent = await ingestDb.client.webhookEvent.create({
      data: {
        tenantId: null,
        provider: 'meta',
        eventKey: `ingest_unassigned_${suffix}`,
        payloadJson: { ok: true },
      },
    });
    const assignedEvent = await ingestDb.client.webhookEvent.create({
      data: {
        tenantId: tenantB.id,
        provider: 'meta',
        eventKey: `ingest_assigned_${suffix}`,
        payloadJson: { ok: true },
      },
    });

    expect(
      await appDb.withTenantContext(tenantA.id, (tx) =>
        tx.webhookEvent.findMany({
          where: { id: { in: [unassignedEvent.id, assignedEvent.id] } },
        }),
      ),
    ).toHaveLength(0);

    expect(
      (
        await appDb.withTenantContext(tenantB.id, (tx) =>
          tx.webhookEvent.findMany({
            where: { id: { in: [unassignedEvent.id, assignedEvent.id] } },
          }),
        )
      ).map((e) => e.id),
    ).toEqual([assignedEvent.id]);

    // Cleanup via adminDb
    await adminDb.client.auditLog.deleteMany({
      where: {
        action: { in: [tenantAudit.action, platformAudit.action, `auth.system.${suffix}`] },
      },
    });
    await adminDb.client.webhookEvent.deleteMany({
      where: { id: { in: [unassignedEvent.id, assignedEvent.id] } },
    });
  });

  it('verifies platform_admin_user PostgreSQL attributes, table ownership, grants, role-switching boundaries, and audit_logs immutability', async () => {
    const roleRows = await adminDb.client.$queryRaw<
      Array<{
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolcanlogin: boolean;
      }>
    >`
      SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolcanlogin
      FROM pg_roles
      WHERE rolname = 'platform_admin_user'
    `;
    expect(roleRows).toEqual([
      {
        rolsuper: false,
        rolbypassrls: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolcanlogin: true,
      },
    ]);

    const ownedTables = await adminDb.client.$queryRaw<Array<{ tablename: string }>>`
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public' AND tableowner = 'platform_admin_user'
    `;
    expect(ownedTables).toHaveLength(0);

    const allAdminGrants = await adminDb.client.$queryRaw<
      Array<{ table_name: string; privileges: string }>
    >`
      SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privileges
      FROM information_schema.role_table_grants
      WHERE grantee = 'platform_admin_user' AND table_schema = 'public'
      GROUP BY table_name
      ORDER BY table_name
    `;
    expect(allAdminGrants).toEqual([
      { table_name: 'audit_logs', privileges: 'INSERT,SELECT' },
      { table_name: 'plans', privileges: 'SELECT' },
      { table_name: 'roles', privileges: 'SELECT' },
      { table_name: 'subscriptions', privileges: 'SELECT' },
      { table_name: 'tenant_invitations', privileges: 'SELECT' },
      { table_name: 'tenant_memberships', privileges: 'DELETE,SELECT' },
      { table_name: 'usage_records', privileges: 'SELECT' },
    ]);

    const columnGrants = await adminDb.client.$queryRaw<
      Array<{ table_name: string; privilege_type: string; columns: string }>
    >`
      SELECT table_name,
             privilege_type,
             string_agg(column_name, ',' ORDER BY column_name) AS columns
      FROM information_schema.column_privileges
      WHERE grantee = 'platform_admin_user'
        AND table_schema = 'public'
        AND table_name IN ('users', 'tenants', 'tenant_memberships')
      GROUP BY table_name, privilege_type
      ORDER BY table_name, privilege_type
    `;
    expect(columnGrants).toEqual([
      {
        table_name: 'tenant_memberships',
        privilege_type: 'SELECT',
        columns: 'created_at,id,role_id,status,tenant_id,updated_at,user_id',
      },
      {
        table_name: 'tenant_memberships',
        privilege_type: 'UPDATE',
        columns: 'status,updated_at',
      },
      {
        table_name: 'tenants',
        privilege_type: 'SELECT',
        columns: 'created_at,deleted_at,id,name,plan_id,slug,status,timezone,updated_at',
      },
      {
        table_name: 'tenants',
        privilege_type: 'UPDATE',
        columns: 'status,updated_at',
      },
      {
        table_name: 'users',
        privilege_type: 'SELECT',
        columns: 'email,id,is_platform_admin,name,status',
      },
    ]);

    const seqGrants = await adminDb.client.$queryRaw<Array<{ object_name: string }>>`
      SELECT object_name
      FROM information_schema.role_usage_grants
      WHERE grantee = 'platform_admin_user' AND object_schema = 'public'
    `;
    expect(seqGrants).toHaveLength(0);

    const adminDefaultAcls = await adminDb.client.$queryRaw<Array<{ defaclacl: string }>>`
      SELECT defaclacl::text AS defaclacl
      FROM pg_default_acl
      WHERE defaclacl::text LIKE '%platform_admin_user%'
    `;
    expect(adminDefaultAcls).toHaveLength(0);

    // Negative privilege tests: secrets, sessions, non-Phase-4 tables, and disallowed mutations
    for (const deniedTable of [
      'auth_tokens',
      'sessions',
      'api_keys',
      'messages',
      'whatsapp_business_accounts',
      '_prisma_migrations',
    ]) {
      await expect(
        platformAdminDb.client.$queryRawUnsafe(`SELECT 1 FROM "${deniedTable}" LIMIT 1`),
      ).rejects.toThrow(/permission denied/i);
    }

    await expect(
      platformAdminDb.client.$executeRawUnsafe(
        `DELETE FROM "tenants" WHERE slug = 'nonexistent-${suffix}'`,
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      platformAdminDb.client.$executeRawUnsafe(
        `UPDATE "users" SET name = 'Tampered' WHERE email = 'nonexistent-${suffix}@example.com'`,
      ),
    ).rejects.toThrow(/permission denied/i);

    // Column-level negative tests: secret/disallowed columns cannot be read or updated
    await expect(
      platformAdminDb.client.$queryRawUnsafe(`SELECT password_hash FROM "users" LIMIT 1`),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      platformAdminDb.client.$queryRawUnsafe(`SELECT settings_json FROM "tenants" LIMIT 1`),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      platformAdminDb.client.$executeRawUnsafe(
        `UPDATE "tenants" SET name = 'Tampered' WHERE slug = 'nonexistent-${suffix}'`,
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      platformAdminDb.client.$executeRawUnsafe(
        `UPDATE "tenants" SET slug = 'tampered' WHERE slug = 'nonexistent-${suffix}'`,
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      platformAdminDb.client.$executeRawUnsafe(
        `UPDATE "tenant_memberships" SET role_id = id WHERE id = '00000000-0000-0000-0000-000000000000'::uuid`,
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      platformAdminDb.client.$executeRawUnsafe(
        `UPDATE "tenant_memberships" SET tenant_id = id WHERE id = '00000000-0000-0000-0000-000000000000'::uuid`,
      ),
    ).rejects.toThrow(/permission denied/i);

    // Role-switching boundaries
    await expect(platformAdminDb.client.$executeRawUnsafe('SET ROLE app_user')).rejects.toThrow(
      /permission denied/i,
    );
    await expect(
      platformAdminDb.client.$executeRawUnsafe('SET ROLE auth_system_user'),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      platformAdminDb.client.$executeRawUnsafe('SET ROLE webhook_ingest_user'),
    ).rejects.toThrow(/permission denied/i);

    await expect(appDb.client.$executeRawUnsafe('SET ROLE platform_admin_user')).rejects.toThrow(
      /permission denied/i,
    );
    await expect(
      authAuditDb.client.$executeRawUnsafe('SET ROLE platform_admin_user'),
    ).rejects.toThrow(/permission denied/i);

    // audit_logs UPDATE and DELETE remain prohibited for platform_admin_user
    await expect(
      platformAdminDb.client.$executeRawUnsafe(
        `UPDATE "audit_logs" SET action = 'tampered' WHERE action = 'nonexistent_${suffix}'`,
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      platformAdminDb.client.$executeRawUnsafe(
        `DELETE FROM "audit_logs" WHERE action = 'nonexistent_${suffix}'`,
      ),
    ).rejects.toThrow(/permission denied/i);
  });

  it('verifies platform_admin_user withTenantContext() transaction-local isolation on subscriptions and usage_records', async () => {
    const tenantA = await adminDb.client.tenant.create({
      data: { name: `Platform Sub A ${suffix}`, slug: `psub-a-${suffix}` },
    });
    const tenantB = await adminDb.client.tenant.create({
      data: { name: `Platform Sub B ${suffix}`, slug: `psub-b-${suffix}` },
    });
    createdTenantIds.push(tenantA.id, tenantB.id);

    const plan = await adminDb.client.plan.create({
      data: {
        code: `plan-${suffix}`,
        name: `Plan ${suffix}`,
        priceCents: 1999,
        currency: 'USD',
      },
    });

    const now = new Date();
    const nextMonth = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    await Promise.all([
      adminDb.client.subscription.create({
        data: {
          tenantId: tenantA.id,
          planId: plan.id,
          provider: 'stripe',
          status: 'ACTIVE',
          periodStart: now,
          periodEnd: nextMonth,
        },
      }),
      adminDb.client.subscription.create({
        data: {
          tenantId: tenantB.id,
          planId: plan.id,
          provider: 'stripe',
          status: 'ACTIVE',
          periodStart: now,
          periodEnd: nextMonth,
        },
      }),
      adminDb.client.usageRecord.create({
        data: {
          tenantId: tenantA.id,
          metric: `messages_sent_${suffix}`,
          quantity: 120,
          periodStart: now,
        },
      }),
      adminDb.client.usageRecord.create({
        data: {
          tenantId: tenantB.id,
          metric: `messages_sent_${suffix}`,
          quantity: 450,
          periodStart: now,
        },
      }),
    ]);

    // Without tenant context, platform_admin_user sees 0 rows on tenant-owned business tables
    expect(
      await platformAdminDb.client.subscription.findMany({
        where: { tenantId: { in: [tenantA.id, tenantB.id] } },
      }),
    ).toHaveLength(0);
    expect(
      await platformAdminDb.client.usageRecord.findMany({
        where: { tenantId: { in: [tenantA.id, tenantB.id] } },
      }),
    ).toHaveLength(0);

    // Inside withTenantContext(tenantA.id), only Tenant A rows are visible
    const tenantAResult = await platformAdminDb.withTenantContext(tenantA.id, async (tx) => {
      const subs = await tx.subscription.findMany({
        where: { tenantId: { in: [tenantA.id, tenantB.id] } },
      });
      const usage = await tx.usageRecord.findMany({
        where: { tenantId: { in: [tenantA.id, tenantB.id] } },
      });
      return { subs, usage };
    });

    expect(tenantAResult.subs).toHaveLength(1);
    expect(tenantAResult.subs[0]?.tenantId).toBe(tenantA.id);
    expect(tenantAResult.usage).toHaveLength(1);
    expect(tenantAResult.usage[0]?.tenantId).toBe(tenantA.id);
    expect(tenantAResult.usage[0]?.quantity).toBe(120);

    // After transaction completes, tenant context does not leak on pooled connections
    const leakedSetting = await platformAdminDb.client.$queryRaw<Array<{ val: string | null }>>`
      SELECT NULLIF(current_setting('app.current_tenant_id', true), '') AS val
    `;
    expect(leakedSetting[0]?.val).toBeNull();
    expect(
      await platformAdminDb.client.subscription.findMany({
        where: { tenantId: { in: [tenantA.id, tenantB.id] } },
      }),
    ).toHaveLength(0);

    // Cleanup plan
    await adminDb.client.subscription.deleteMany({
      where: { tenantId: { in: [tenantA.id, tenantB.id] } },
    });
    await adminDb.client.plan.delete({ where: { id: plan.id } });
  });

  it('verifies platform_admin_user non-deleted user count query succeeds without users.deleted_at grant', async () => {
    const activeUser = await adminDb.client.user.create({
      data: {
        email: `count-active-${suffix}@example.com`,
        passwordHash: 'x',
        name: 'Active Count User',
        status: 'ACTIVE',
      },
    });
    const deletedUser = await adminDb.client.user.create({
      data: {
        email: `count-deleted-${suffix}@example.com`,
        passwordHash: 'x',
        name: 'Deleted Count User',
        status: 'DELETED',
        deletedAt: new Date(),
      },
    });
    createdUserIds.push(activeUser.id, deletedUser.id);

    const nonDeletedCount = await platformAdminDb.client.user.count({
      where: { status: { not: 'DELETED' } },
    });
    const scopedNonDeletedCount = await platformAdminDb.client.user.count({
      where: {
        id: { in: [activeUser.id, deletedUser.id] },
        status: { not: 'DELETED' },
      },
    });
    expect(nonDeletedCount).toBeGreaterThanOrEqual(1);
    expect(scopedNonDeletedCount).toBe(1);

    await expect(
      platformAdminDb.client.$queryRawUnsafe(`SELECT deleted_at FROM "users" LIMIT 1`),
    ).rejects.toThrow(/permission denied/i);
  });

  it('verifies webhook_ingest_user least-privilege grants, role boundaries, and app_user worker webhook update RLS', async () => {
    const ingestGrants = await adminDb.client.$queryRaw<
      Array<{ table_name: string; privileges: string }>
    >`
      SELECT table_name, string_agg(privilege_type, ',' ORDER BY privilege_type) AS privileges
      FROM information_schema.role_table_grants
      WHERE grantee = 'webhook_ingest_user' AND table_schema = 'public'
      GROUP BY table_name
      ORDER BY table_name
    `;
    expect(ingestGrants).toEqual([{ table_name: 'webhook_events', privileges: 'INSERT,SELECT' }]);

    for (const deniedTable of [
      'users',
      'tenants',
      'auth_tokens',
      'sessions',
      'api_keys',
      'messages',
      'audit_logs',
    ]) {
      await expect(
        ingestDb.client.$queryRawUnsafe(`SELECT 1 FROM "${deniedTable}" LIMIT 1`),
      ).rejects.toThrow(/permission denied/i);
    }

    await expect(
      ingestDb.client.$executeRawUnsafe(
        `DELETE FROM "webhook_events" WHERE event_key = 'nonexistent_${suffix}'`,
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(ingestDb.client.$executeRawUnsafe('SET ROLE app_user')).rejects.toThrow(
      /permission denied/i,
    );
    await expect(ingestDb.client.$executeRawUnsafe('SET ROLE platform_admin_user')).rejects.toThrow(
      /permission denied/i,
    );

    // Column-level least-privilege checks for webhook_ingest_user
    const ingestColumnGrants = await adminDb.client.$queryRaw<
      Array<{ table_name: string; privilege_type: string; columns: string }>
    >`
      SELECT table_name,
             privilege_type,
             string_agg(column_name, ',' ORDER BY column_name) AS columns
      FROM information_schema.column_privileges
      WHERE grantee = 'webhook_ingest_user'
        AND table_schema = 'public'
        AND table_name IN ('whatsapp_business_accounts', 'phone_numbers', 'webhook_events')
        AND privilege_type IN ('SELECT', 'UPDATE')
      GROUP BY table_name, privilege_type
      ORDER BY table_name, privilege_type
    `;
    expect(ingestColumnGrants).toEqual([
      {
        table_name: 'phone_numbers',
        privilege_type: 'SELECT',
        columns: 'id,meta_phone_number_id,tenant_id,waba_id',
      },
      {
        table_name: 'webhook_events',
        privilege_type: 'SELECT',
        columns:
          'attempt_count,dispatched_at,event_key,event_timestamp,event_type,id,last_error,meta_phone_number_id,meta_waba_id,payload_json,processed_at,processing_started_at,provider,received_at,status,tenant_id',
      },
      {
        table_name: 'webhook_events',
        privilege_type: 'UPDATE',
        columns: 'dispatched_at,last_error,processing_started_at,status',
      },
      {
        table_name: 'whatsapp_business_accounts',
        privilege_type: 'SELECT',
        columns: 'id,meta_waba_id,tenant_id',
      },
    ]);

    // Negative column-level SELECT/UPDATE checks for webhook_ingest_user
    await expect(
      ingestDb.client.$queryRawUnsafe(
        `SELECT credential_ref FROM "whatsapp_business_accounts" LIMIT 1`,
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      ingestDb.client.$executeRawUnsafe(
        `UPDATE "webhook_events" SET payload_json = '{}'::jsonb WHERE event_key = 'nonexistent_${suffix}'`,
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      ingestDb.client.$executeRawUnsafe(
        `UPDATE "webhook_events" SET tenant_id = NULL WHERE event_key = 'nonexistent_${suffix}'`,
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      ingestDb.client.$executeRawUnsafe(
        `UPDATE "webhook_events" SET processed_at = NOW() WHERE event_key = 'nonexistent_${suffix}'`,
      ),
    ).rejects.toThrow(/permission denied/i);

    // Tenant A worker (app_user) can update Tenant A's webhook_events, not Tenant B's
    const tenantA = await adminDb.client.tenant.create({
      data: { name: `WH Tenant A ${suffix}`, slug: `wh-a-${suffix}` },
    });
    const tenantB = await adminDb.client.tenant.create({
      data: { name: `WH Tenant B ${suffix}`, slug: `wh-b-${suffix}` },
    });
    createdTenantIds.push(tenantA.id, tenantB.id);

    const evA = await ingestDb.client.webhookEvent.create({
      data: {
        tenantId: tenantA.id,
        provider: 'meta',
        eventKey: `wh_rls_a_${suffix}`,
        eventType: 'message',
        payloadJson: { kind: 'message' },
      },
    });
    const evB = await ingestDb.client.webhookEvent.create({
      data: {
        tenantId: tenantB.id,
        provider: 'meta',
        eventKey: `wh_rls_b_${suffix}`,
        eventType: 'message',
        payloadJson: { kind: 'message' },
      },
    });

    const updatedInA = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.webhookEvent.updateMany({
        where: { id: { in: [evA.id, evB.id] } },
        data: { status: 'PROCESSED', processedAt: new Date() },
      }),
    );
    expect(updatedInA.count).toBe(1);

    // webhook_ingest_user cannot update terminal PROCESSED rows under hardened RLS
    const ingestModifyProcessed = await ingestDb.client.webhookEvent.updateMany({
      where: { id: evA.id },
      data: { status: 'PENDING' },
    });
    expect(ingestModifyProcessed.count).toBe(0);

    const checkB = await adminDb.client.webhookEvent.findUniqueOrThrow({ where: { id: evB.id } });
    expect(checkB.status).toBe('PENDING');

    await adminDb.client.webhookEvent.deleteMany({ where: { id: { in: [evA.id, evB.id] } } });
  });

  it('enforces Phase 7 RLS isolation, unique contacts, composite group/template FKs, and append-only consent_records', async () => {
    const [tenantA, tenantB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `P7 Tenant A ${suffix}`, slug: `p7-a-${suffix}` },
      }),
      adminDb.client.tenant.create({
        data: { name: `P7 Tenant B ${suffix}`, slug: `p7-b-${suffix}` },
      }),
    ]);
    createdTenantIds.push(tenantA.id, tenantB.id);

    const [contactA, contactB, groupA, wabaA] = await Promise.all([
      adminDb.client.contact.create({
        data: { tenantId: tenantA.id, phoneE164: '+919800000001', name: 'A1' },
      }),
      adminDb.client.contact.create({
        data: { tenantId: tenantB.id, phoneE164: '+919800000001', name: 'B1' },
      }),
      adminDb.client.contactGroup.create({
        data: { tenantId: tenantA.id, name: `Group A ${suffix}` },
      }),
      adminDb.client.whatsappBusinessAccount.create({
        data: { tenantId: tenantA.id, metaWabaId: `p7_waba_${suffix}`, displayName: 'WABA A' },
      }),
    ]);

    // Same phoneE164 allowed in separate tenants, blocked within same tenant
    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.contact.create({
          data: { tenantId: tenantA.id, phoneE164: '+919800000001', name: 'Dup A1' },
        }),
      ),
    ).rejects.toThrow(/Unique constraint/i);

    // Cross-tenant group membership blocked by composite FK + RLS
    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.contactGroupMember.create({
          data: { tenantId: tenantA.id, groupId: groupA.id, contactId: contactB.id },
        }),
      ),
    ).rejects.toThrow();

    // Cross-tenant template creation against Tenant A WABA blocked
    await expect(
      appDb.withTenantContext(tenantB.id, (tx) =>
        tx.messageTemplate.create({
          data: {
            tenantId: tenantB.id,
            wabaId: wabaA.id,
            name: 'cross_tenant_tpl',
            language: 'en_US',
            category: 'UTILITY',
          },
        }),
      ),
    ).rejects.toThrow();

    // ConsentRecord is append-only for app_user (UPDATE revoked)
    const consent = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.consentRecord.create({
        data: {
          tenantId: tenantA.id,
          contactId: contactA.id,
          purpose: 'whatsapp_marketing',
          status: 'OPTED_IN',
          source: 'web_form',
        },
      }),
    );

    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.consentRecord.update({
          where: { id: consent.id },
          data: { status: 'OPTED_OUT' },
        }),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.consentRecord.delete({
          where: { id: consent.id },
        }),
      ),
    ).rejects.toThrow(/permission denied/i);

    // Tenant B cannot see Tenant A's contacts, groups, or consent records
    const tenantBVisible = await appDb.withTenantContext(tenantB.id, async (tx) => {
      const contacts = await tx.contact.findMany({ where: { id: contactA.id } });
      const groups = await tx.contactGroup.findMany({ where: { id: groupA.id } });
      const consents = await tx.consentRecord.findMany({ where: { id: consent.id } });
      return { contacts, groups, consents };
    });
    expect(tenantBVisible.contacts).toHaveLength(0);
    expect(tenantBVisible.groups).toHaveLength(0);
    expect(tenantBVisible.consents).toHaveLength(0);
  });

  it('enforces Phase 8 messaging RLS, composite FKs, idempotency uniqueness, and append-only message_events', async () => {
    const [tenantA, tenantB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `P8 Tenant A ${suffix}`, slug: `p8-a-${suffix}` },
      }),
      adminDb.client.tenant.create({
        data: { name: `P8 Tenant B ${suffix}`, slug: `p8-b-${suffix}` },
      }),
    ]);
    createdTenantIds.push(tenantA.id, tenantB.id);

    const [wabaA, contactA, contactB] = await Promise.all([
      adminDb.client.whatsappBusinessAccount.create({
        data: { tenantId: tenantA.id, metaWabaId: `p8_waba_${suffix}`, displayName: 'WABA A' },
      }),
      adminDb.client.contact.create({
        data: { tenantId: tenantA.id, phoneE164: '+919811111111', name: 'A' },
      }),
      adminDb.client.contact.create({
        data: { tenantId: tenantB.id, phoneE164: '+919822222222', name: 'B' },
      }),
    ]);

    const phoneA = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenantA.id,
        wabaId: wabaA.id,
        metaPhoneNumberId: `p8_pn_${suffix}`,
        displayPhoneNumber: '+91 98000 00000',
      },
    });

    const convA = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.conversation.create({
        data: { tenantId: tenantA.id, phoneNumberId: phoneA.id, contactId: contactA.id },
      }),
    );

    const msgA = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.message.create({
        data: {
          tenantId: tenantA.id,
          conversationId: convA.id,
          wabaId: wabaA.id,
          phoneNumberId: phoneA.id,
          contactId: contactA.id,
          direction: 'OUTBOUND',
          type: 'TEXT',
          status: 'QUEUED',
          idempotencyKey: `idem-${suffix}`,
          metaMessageId: `wamid.p8.${suffix}`,
          payloadJson: { body: 'hi' },
        },
      }),
    );

    // Duplicate idempotencyKey within same tenant blocked
    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.message.create({
          data: {
            tenantId: tenantA.id,
            conversationId: convA.id,
            wabaId: wabaA.id,
            phoneNumberId: phoneA.id,
            contactId: contactA.id,
            direction: 'OUTBOUND',
            type: 'TEXT',
            status: 'QUEUED',
            idempotencyKey: `idem-${suffix}`,
            payloadJson: { body: 'dup' },
          },
        }),
      ),
    ).rejects.toThrow(/Unique constraint/i);

    // Cross-tenant composite FK blocked (Tenant B contact inside Tenant A message)
    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.message.create({
          data: {
            tenantId: tenantA.id,
            conversationId: convA.id,
            wabaId: wabaA.id,
            phoneNumberId: phoneA.id,
            contactId: contactB.id,
            direction: 'OUTBOUND',
            type: 'TEXT',
            status: 'QUEUED',
            payloadJson: { body: 'cross' },
          },
        }),
      ),
    ).rejects.toThrow();

    // Append-only message_events: UPDATE and DELETE denied for app_user
    const ev = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.messageEvent.create({
        data: {
          tenantId: tenantA.id,
          messageId: msgA.id,
          previousStatus: null,
          eventType: 'QUEUED',
          source: 'api',
        },
      }),
    );

    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.messageEvent.update({ where: { id: ev.id }, data: { eventType: 'SENT' } }),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      appDb.withTenantContext(tenantA.id, (tx) => tx.messageEvent.delete({ where: { id: ev.id } })),
    ).rejects.toThrow(/permission denied/i);

    // Tenant B cannot see Tenant A's messages or events
    const bMessages = await appDb.withTenantContext(tenantB.id, (tx) =>
      tx.message.findMany({ where: { id: msgA.id } }),
    );
    expect(bMessages).toHaveLength(0);
  });

  it('enforces RLS, cross-tenant FK isolation, and recipient uniqueness on campaigns and campaign_recipients', async () => {
    const plan = await adminDb.client.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    const [tenantA, tenantB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `Camp RLS A ${suffix}`, slug: `crls-a-${suffix}`, planId: plan.id },
      }),
      adminDb.client.tenant.create({
        data: { name: `Camp RLS B ${suffix}`, slug: `crls-b-${suffix}`, planId: plan.id },
      }),
    ]);
    createdTenantIds.push(tenantA.id, tenantB.id);

    const contactA = await adminDb.client.contact.create({
      data: { tenantId: tenantA.id, phoneE164: '+919820000001', name: 'Camp A Contact' },
    });
    const contactB = await adminDb.client.contact.create({
      data: { tenantId: tenantB.id, phoneE164: '+919820000002', name: 'Camp B Contact' },
    });

    const campA = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.campaign.create({
        data: {
          tenantId: tenantA.id,
          name: 'Tenant A Draft Campaign',
          description: 'RLS test campaign',
        },
      }),
    );

    // Without tenant context, app_user sees 0 campaigns
    expect(await appDb.client.campaign.findMany({ where: { id: campA.id } })).toHaveLength(0);

    // Tenant B cannot see or mutate Tenant A's campaign
    expect(
      await appDb.withTenantContext(tenantB.id, (tx) =>
        tx.campaign.findMany({ where: { id: campA.id } }),
      ),
    ).toHaveLength(0);

    // Tenant A cannot attach Tenant B's contact to Tenant A's campaign (composite FK + RLS)
    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.campaignRecipient.create({
          data: {
            tenantId: tenantA.id,
            campaignId: campA.id,
            contactId: contactB.id,
          },
        }),
      ),
    ).rejects.toThrow();

    // Tenant A can add contactA once, and duplicate (campaignId, contactId) is rejected
    await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.campaignRecipient.create({
        data: {
          tenantId: tenantA.id,
          campaignId: campA.id,
          contactId: contactA.id,
        },
      }),
    );

    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.campaignRecipient.create({
          data: {
            tenantId: tenantA.id,
            campaignId: campA.id,
            contactId: contactA.id,
          },
        }),
      ),
    ).rejects.toThrow();

    // Tenant B cannot see Tenant A's campaign recipients
    expect(
      await appDb.withTenantContext(tenantB.id, (tx) =>
        tx.campaignRecipient.findMany({ where: { campaignId: campA.id } }),
      ),
    ).toHaveLength(0);

    // Phase 10.2: campaign_audience_exclusions RLS, cross-tenant FK & uniqueness
    const exclContactA = await adminDb.client.contact.create({
      data: { tenantId: tenantA.id, phoneE164: '+919820000003', name: 'Excl Contact A' },
    });
    await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.campaignAudienceExclusion.create({
        data: {
          tenantId: tenantA.id,
          campaignId: campA.id,
          contactId: exclContactA.id,
          reason: 'CONSENT_UNKNOWN',
          detail: 'No opt-in',
        },
      }),
    );

    expect(
      await appDb.client.campaignAudienceExclusion.findMany({ where: { campaignId: campA.id } }),
    ).toHaveLength(0);
    expect(
      await appDb.withTenantContext(tenantB.id, (tx) =>
        tx.campaignAudienceExclusion.findMany({ where: { campaignId: campA.id } }),
      ),
    ).toHaveLength(0);

    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.campaignAudienceExclusion.create({
          data: {
            tenantId: tenantA.id,
            campaignId: campA.id,
            contactId: contactB.id,
            reason: 'CONSENT_UNKNOWN',
          },
        }),
      ),
    ).rejects.toThrow();

    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.campaignAudienceExclusion.create({
          data: {
            tenantId: tenantA.id,
            campaignId: campA.id,
            contactId: exclContactA.id,
            reason: 'CONSENT_OPTED_OUT',
          },
        }),
      ),
    ).rejects.toThrow();
  });
});
