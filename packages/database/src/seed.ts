import {
  type PrismaClient,
  TenantStatus,
  UserStatus,
  MembershipStatus,
  ConsentStatus,
} from './generated/prisma/client.js';

// Non-loginable placeholder hash for Phase 2 dev seed only (auth arrives in Phase 3).
const DEV_PLACEHOLDER_HASH = '$argon2id$v=19$m=65536,t=3,p=4$dev-seed-placeholder-not-loginable';

export async function runSeed(prisma: PrismaClient): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const starterPlan = await tx.plan.upsert({
      where: { code: 'starter' },
      update: { name: 'Starter Plan', priceCents: 199900, currency: 'INR', active: true },
      create: {
        code: 'starter',
        name: 'Starter Plan',
        priceCents: 199900,
        currency: 'INR',
        limitsJson: { maxPhoneNumbers: 1, maxSeats: 5 },
        active: true,
      },
    });

    const growthPlan = await tx.plan.upsert({
      where: { code: 'growth' },
      update: { name: 'Growth Plan', priceCents: 499900, currency: 'INR', active: true },
      create: {
        code: 'growth',
        name: 'Growth Plan',
        priceCents: 499900,
        currency: 'INR',
        limitsJson: { maxPhoneNumbers: 3, maxSeats: 15 },
        active: true,
      },
    });

    const permissionDefs = [
      { key: 'platform:admin', description: 'Manage platform tenants, plans, and diagnostics' },
      { key: 'tenants:manage', description: 'Manage tenant workspace settings and billing' },
      { key: 'team:read', description: 'View tenant team members and invitations' },
      {
        key: 'team:manage',
        description: 'Invite team members, change roles, and manage membership access',
      },
      {
        key: 'whatsapp:manage',
        description: 'Manage WhatsApp Business Accounts and phone numbers',
      },
      { key: 'contacts:read', description: 'View permitted tenant contacts' },
      { key: 'contacts:browse', description: 'Browse all tenant contacts and groups' },
      { key: 'contacts:write', description: 'Create, update, and import tenant contacts' },
      {
        key: 'inbox:read_assigned',
        description: 'View conversations assigned to the current user',
      },
      { key: 'inbox:read_all', description: 'View all tenant conversations in Shared Inbox' },
      { key: 'inbox:assign', description: 'Assign or reassign conversations to team members' },
      { key: 'inbox:manage_status', description: 'Close or reopen permitted conversations' },
      { key: 'messages:send', description: 'Send WhatsApp messages and templates' },
      { key: 'templates:read', description: 'View synced WhatsApp message templates' },
      { key: 'templates:manage', description: 'Sync and manage WhatsApp message templates' },
      { key: 'campaigns:read', description: 'View tenant campaigns, recipients, and statistics' },
      { key: 'campaigns:write', description: 'Create, update, and delete draft campaigns' },
    ];

    const permissions = new Map<string, string>();
    for (const perm of permissionDefs) {
      const record = await tx.permission.upsert({
        where: { key: perm.key },
        update: { description: perm.description },
        create: perm,
      });
      permissions.set(perm.key, record.id);
    }

    const ensureSystemRole = async (name: string, permKeys: string[]) => {
      const existing = await tx.role.findFirst({
        where: { tenantId: null, name },
      });
      const role =
        existing ??
        (await tx.role.create({
          data: { tenantId: null, name, isSystem: true },
        }));

      const desiredPermIds = permKeys
        .map((key) => permissions.get(key))
        .filter((id): id is string => Boolean(id));

      await tx.rolePermission.deleteMany({
        where: {
          roleId: role.id,
          permissionId: { notIn: desiredPermIds },
        },
      });

      for (const permissionId of desiredPermIds) {
        await tx.rolePermission.upsert({
          where: { roleId_permissionId: { roleId: role.id, permissionId } },
          update: {},
          create: { roleId: role.id, permissionId },
        });
      }
      return role;
    };

    const ownerRole = await ensureSystemRole('Tenant Owner', [
      'tenants:manage',
      'team:read',
      'team:manage',
      'whatsapp:manage',
      'contacts:read',
      'contacts:browse',
      'contacts:write',
      'inbox:read_assigned',
      'inbox:read_all',
      'inbox:assign',
      'inbox:manage_status',
      'messages:send',
      'templates:read',
      'templates:manage',
      'campaigns:read',
      'campaigns:write',
    ]);
    await ensureSystemRole('Tenant Admin', [
      'team:read',
      'team:manage',
      'whatsapp:manage',
      'contacts:read',
      'contacts:browse',
      'contacts:write',
      'inbox:read_assigned',
      'inbox:read_all',
      'inbox:assign',
      'inbox:manage_status',
      'messages:send',
      'templates:read',
      'templates:manage',
      'campaigns:read',
      'campaigns:write',
    ]);
    await ensureSystemRole('Manager', [
      'team:read',
      'contacts:read',
      'contacts:browse',
      'inbox:read_assigned',
      'inbox:read_all',
      'inbox:assign',
      'inbox:manage_status',
      'messages:send',
    ]);
    await ensureSystemRole('Agent', [
      'contacts:read',
      'inbox:read_assigned',
      'inbox:manage_status',
      'messages:send',
    ]);
    await ensureSystemRole('Viewer', ['contacts:read', 'inbox:read_assigned']);

    await tx.user.upsert({
      where: { email: 'platform-admin@dev.local' },
      update: { name: 'Dev Platform Admin', isPlatformAdmin: true, status: UserStatus.ACTIVE },
      create: {
        email: 'platform-admin@dev.local',
        passwordHash: DEV_PLACEHOLDER_HASH,
        name: 'Dev Platform Admin',
        isPlatformAdmin: true,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
      },
    });

    const acmeTenant = await tx.tenant.upsert({
      where: { slug: 'acme-corp' },
      update: { name: 'Acme Corp (Dev)', status: TenantStatus.ACTIVE, planId: starterPlan.id },
      create: {
        name: 'Acme Corp (Dev)',
        slug: 'acme-corp',
        status: TenantStatus.ACTIVE,
        planId: starterPlan.id,
        timezone: 'Asia/Kolkata',
      },
    });

    const globexTenant = await tx.tenant.upsert({
      where: { slug: 'globex-retail' },
      update: { name: 'Globex Retail (Dev)', status: TenantStatus.ACTIVE, planId: growthPlan.id },
      create: {
        name: 'Globex Retail (Dev)',
        slug: 'globex-retail',
        status: TenantStatus.ACTIVE,
        planId: growthPlan.id,
        timezone: 'UTC',
      },
    });

    const acmeOwner = await tx.user.upsert({
      where: { email: 'owner@acme-dev.local' },
      update: { name: 'Acme Owner', status: UserStatus.ACTIVE },
      create: {
        email: 'owner@acme-dev.local',
        passwordHash: DEV_PLACEHOLDER_HASH,
        name: 'Acme Owner',
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
      },
    });

    const globexOwner = await tx.user.upsert({
      where: { email: 'owner@globex-dev.local' },
      update: { name: 'Globex Owner', status: UserStatus.ACTIVE },
      create: {
        email: 'owner@globex-dev.local',
        passwordHash: DEV_PLACEHOLDER_HASH,
        name: 'Globex Owner',
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
      },
    });

    await tx.tenantMembership.upsert({
      where: { tenantId_userId: { tenantId: acmeTenant.id, userId: acmeOwner.id } },
      update: { roleId: ownerRole.id, status: MembershipStatus.ACTIVE },
      create: {
        tenantId: acmeTenant.id,
        userId: acmeOwner.id,
        roleId: ownerRole.id,
        status: MembershipStatus.ACTIVE,
      },
    });

    await tx.tenantMembership.upsert({
      where: { tenantId_userId: { tenantId: globexTenant.id, userId: globexOwner.id } },
      update: { roleId: ownerRole.id, status: MembershipStatus.ACTIVE },
      create: {
        tenantId: globexTenant.id,
        userId: globexOwner.id,
        roleId: ownerRole.id,
        status: MembershipStatus.ACTIVE,
      },
    });

    await tx.contact.upsert({
      where: { tenantId_phoneE164: { tenantId: acmeTenant.id, phoneE164: '+919000000001' } },
      update: { name: 'Acme Test Contact' },
      create: {
        tenantId: acmeTenant.id,
        phoneE164: '+919000000001',
        name: 'Acme Test Contact',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });

    await tx.contact.upsert({
      where: { tenantId_phoneE164: { tenantId: globexTenant.id, phoneE164: '+919000000002' } },
      update: { name: 'Globex Test Contact' },
      create: {
        tenantId: globexTenant.id,
        phoneE164: '+919000000002',
        name: 'Globex Test Contact',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
  });
}
