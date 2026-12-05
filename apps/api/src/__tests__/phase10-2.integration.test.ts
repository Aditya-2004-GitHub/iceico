import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CampaignMaterializationStatus,
  CampaignRecipientStatus,
  ConsentStatus,
  createDatabaseService,
  type DatabaseService,
  MembershipStatus,
  UserStatus,
} from '@whatsapp-saas/database';
import { createApp } from '../app.js';
import { parseApiEnv } from '../config/env.js';
import { createLogger } from '../common/logger/logger.js';
import { hashPassword } from '../modules/auth/auth.crypto.js';
import { CampaignsRepository } from '../modules/campaigns/campaigns.repository.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL']!;
const appUrl = process.env['APP_DATABASE_URL']!;
const authAuditUrl = process.env['AUTH_DATABASE_URL'] ?? adminUrl;
const platformAdminUrl = process.env['PLATFORM_ADMIN_DATABASE_URL'] ?? adminUrl;
const ingestUrl = process.env['INGEST_DATABASE_URL'] ?? adminUrl;

function extractCookies(setCookieHeader: string | string[] | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  const lines = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const line of lines) {
    const first = line.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      cookies[first.slice(0, eq)] = first.slice(eq + 1);
    }
  }
  return cookies;
}

function toCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

describe('Phase 10.2: Audience Selection & Immutable Recipient Snapshots Integration', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let authAuditDb: DatabaseService;
  let platformAdminDb: DatabaseService;
  let ingestDb: DatabaseService;
  let app: ReturnType<typeof createApp>;

  const suffix = randomUUID().slice(0, 8);
  const password = 'AudPass!2026';
  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];

  let tenantAId = '';
  let tenantBId = '';
  let ownerAEmail = '';
  let ownerBEmail = '';
  let groupA1Id = '';
  let groupA2Id = '';
  let groupBId = '';
  let eligible1Id = '';

  beforeAll(async () => {
    const env = parseApiEnv();
    const logger = createLogger('silent', 'api-phase10-2-test');

    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl });
    authAuditDb = createDatabaseService({ databaseUrl: authAuditUrl });
    platformAdminDb = createDatabaseService({ databaseUrl: platformAdminUrl });
    ingestDb = createDatabaseService({ databaseUrl: ingestUrl });

    await Promise.all([
      adminDb.connect(),
      appDb.connect(),
      authAuditDb.connect(),
      platformAdminDb.connect(),
      ingestDb.connect(),
    ]);

    const plan = await adminDb.client.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    const ownerRole = await adminDb.client.role.findFirstOrThrow({
      where: { tenantId: null, name: 'Tenant Owner' },
    });

    const [tenantA, tenantB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `Aud Tenant A ${suffix}`, slug: `aud-a-${suffix}`, planId: plan.id },
      }),
      adminDb.client.tenant.create({
        data: { name: `Aud Tenant B ${suffix}`, slug: `aud-b-${suffix}`, planId: plan.id },
      }),
    ]);
    tenantAId = tenantA.id;
    tenantBId = tenantB.id;
    createdTenantIds.push(tenantAId, tenantBId);

    const passwordHash = await hashPassword(password);
    ownerAEmail = `aud_owner_a_${suffix}@example.com`;
    ownerBEmail = `aud_owner_b_${suffix}@example.com`;

    const [ownerA, ownerB] = await Promise.all([
      adminDb.client.user.create({
        data: {
          email: ownerAEmail,
          passwordHash,
          name: 'Aud Owner A',
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
      adminDb.client.user.create({
        data: {
          email: ownerBEmail,
          passwordHash,
          name: 'Aud Owner B',
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
    ]);
    createdUserIds.push(ownerA.id, ownerB.id);

    await adminDb.client.tenantMembership.createMany({
      data: [
        {
          tenantId: tenantAId,
          userId: ownerA.id,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
        {
          tenantId: tenantBId,
          userId: ownerB.id,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
      ],
    });

    const [gA1, gA2, gB] = await Promise.all([
      adminDb.client.contactGroup.create({
        data: { tenantId: tenantAId, name: `VIP ${suffix}` },
      }),
      adminDb.client.contactGroup.create({
        data: { tenantId: tenantAId, name: `Newsletter ${suffix}` },
      }),
      adminDb.client.contactGroup.create({
        data: { tenantId: tenantBId, name: `Tenant B Group ${suffix}` },
      }),
    ]);
    groupA1Id = gA1.id;
    groupA2Id = gA2.id;
    groupBId = gB.id;

    // Contacts in Tenant A: 2 eligible (1 overlapping), 1 invalid phone, 1 opted-out, 1 unknown, 1 archived
    const [e1, e2, inv, optOut, unk, arch] = await Promise.all([
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919840000001',
          name: 'Alice Original',
          attributesJson: { city: 'Pune', tier: 'gold' },
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919840000002',
          name: 'Bob Original',
          attributesJson: { city: 'Mumbai' },
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '98400invalid',
          name: 'Invalid Phone',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919840000004',
          name: 'Opted Out',
          consentStatus: ConsentStatus.OPTED_OUT,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919840000005',
          name: 'Unknown Consent',
          consentStatus: ConsentStatus.UNKNOWN,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919840000006',
          name: 'Archived Contact',
          consentStatus: ConsentStatus.OPTED_IN,
          deletedAt: new Date(),
        },
      }),
    ]);
    eligible1Id = e1.id;

    // Overlap: e1 is in BOTH gA1 and gA2
    await adminDb.client.contactGroupMember.createMany({
      data: [
        { tenantId: tenantAId, groupId: groupA1Id, contactId: e1.id },
        { tenantId: tenantAId, groupId: groupA2Id, contactId: e1.id },
        { tenantId: tenantAId, groupId: groupA1Id, contactId: e2.id },
        { tenantId: tenantAId, groupId: groupA1Id, contactId: inv.id },
        { tenantId: tenantAId, groupId: groupA2Id, contactId: optOut.id },
        { tenantId: tenantAId, groupId: groupA2Id, contactId: unk.id },
        { tenantId: tenantAId, groupId: groupA2Id, contactId: arch.id },
      ],
    });

    app = createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      ingestDb,
    });
  });

  afterAll(async () => {
    if (adminDb && createdTenantIds.length > 0) {
      await adminDb.client.auditLog.deleteMany({ where: { tenantId: { in: createdTenantIds } } });
      await adminDb.client.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
    }
    if (adminDb && createdUserIds.length > 0) {
      await adminDb.client.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await Promise.all([
      ingestDb?.disconnect(),
      platformAdminDb?.disconnect(),
      authAuditDb?.disconnect(),
      appDb?.disconnect(),
      adminDb?.disconnect(),
    ]);
  });

  async function loginAs(email: string): Promise<Record<string, string>> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password });
    expect(res.status).toBe(200);
    return extractCookies(res.headers['set-cookie']);
  }

  it('previews, deduplicates overlapping groups, rejects cross-tenant groups, materializes immutable snapshots, and blocks mutation', async () => {
    const ownerACookies = await loginAs(ownerAEmail);
    const ownerBCookies = await loginAs(ownerBEmail);
    const msgBefore = await adminDb.client.message.count({ where: { tenantId: tenantAId } });

    const campRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: 'Audience Snapshot Campaign' });
    expect(campRes.status).toBe(201);
    const campId = campRes.body.data.id as string;

    // 1. Cross-tenant group rejection
    const crossGroupPreview = await request(app)
      .post(`/api/v1/campaigns/${campId}/audience/preview`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [groupBId] });
    expect(crossGroupPreview.status).toBe(404);

    // 2. Preview counts without writing recipients or exclusions
    const previewRes = await request(app)
      .post(`/api/v1/campaigns/${campId}/audience/preview`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [groupA1Id, groupA2Id] });
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.data).toMatchObject({
      selectedCount: 7,
      deduplicatedCount: 6,
      duplicateCount: 1,
      eligibleCount: 2,
      excludedCount: 4,
      materializedCount: 0,
      exclusionsByReason: {
        INVALID_PHONE: 1,
        ARCHIVED_CONTACT: 1,
        CONSENT_OPTED_OUT: 1,
        CONSENT_UNKNOWN: 1,
      },
    });
    expect(await adminDb.client.campaignRecipient.count({ where: { campaignId: campId } })).toBe(0);

    // 3. Concurrent materialization requests -> one succeeds, second either returns idempotent 200 or 409 in-progress conflict
    const [mat1, mat2] = await Promise.all([
      request(app)
        .post(`/api/v1/campaigns/${campId}/audience/materialize`)
        .set('Cookie', toCookieHeader(ownerACookies))
        .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
        .send({ groupIds: [groupA1Id, groupA2Id] }),
      request(app)
        .post(`/api/v1/campaigns/${campId}/audience/materialize`)
        .set('Cookie', toCookieHeader(ownerACookies))
        .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
        .send({ groupIds: [groupA1Id, groupA2Id] }),
    ]);
    const statuses = [mat1.status, mat2.status].sort((a, b) => a - b);
    expect([
      [200, 200],
      [200, 409],
    ]).toContainEqual(statuses);
    if (mat1.status === 200 && mat2.status === 200) {
      expect(
        [mat1.body.data.alreadyMaterialized, mat2.body.data.alreadyMaterialized].sort(),
      ).toEqual([false, true]);
    }
    expect(await adminDb.client.campaignRecipient.count({ where: { campaignId: campId } })).toBe(2);
    expect(
      await adminDb.client.campaignAudienceExclusion.count({ where: { campaignId: campId } }),
    ).toBe(4);

    // 4. Attempting to overwrite materialized audience with different groups is rejected (409)
    const overwriteRes = await request(app)
      .post(`/api/v1/campaigns/${campId}/audience/materialize`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [groupA1Id] });
    expect(overwriteRes.status).toBe(409);

    // 5. Attempting to mutate config or delete materialized campaign is rejected (409)
    const mutateConfigRes = await request(app)
      .patch(`/api/v1/campaigns/${campId}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ config: { tampered: true } });
    expect(mutateConfigRes.status).toBe(409);

    const deleteRes = await request(app)
      .delete(`/api/v1/campaigns/${campId}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!);
    expect(deleteRes.status).toBe(409);

    // 6. Snapshot immutability: edit contact, remove from group, and revoke consent AFTER snapshot
    await adminDb.client.contact.update({
      where: { id: eligible1Id },
      data: {
        name: 'Alice Edited Later',
        phoneE164: '+919849999999',
        attributesJson: { city: 'Delhi' },
        consentStatus: ConsentStatus.OPTED_OUT,
      },
    });
    await adminDb.client.contactGroupMember.deleteMany({
      where: { tenantId: tenantAId, contactId: eligible1Id },
    });

    const recipientsRes = await request(app)
      .get(`/api/v1/campaigns/${campId}/recipients`)
      .set('Cookie', toCookieHeader(ownerACookies));
    expect(recipientsRes.status).toBe(200);
    const aliceRec = (
      recipientsRes.body.data.items as Array<{
        id: string;
        contactId: string;
        snapshotVersion: number;
        liveContact: {
          name: string | null;
          phoneE164: string;
          consentStatus: string;
        };
        snapshot: {
          version: number;
          displayName: string;
          phoneE164: string;
          attributes: Record<string, unknown>;
          sourceGroupIds: string[];
          consentStatusAtSnapshot: string;
        };
      }>
    ).find((r) => r.contactId === eligible1Id);
    expect(aliceRec).toBeDefined();
    expect(aliceRec).not.toHaveProperty('contactName');
    expect(aliceRec).not.toHaveProperty('contactPhoneE164');
    expect(aliceRec).not.toHaveProperty('contactConsentStatus');
    expect(aliceRec?.liveContact).toEqual({
      name: 'Alice Edited Later',
      phoneE164: '+919849999999',
      consentStatus: 'OPTED_OUT',
    });
    expect(aliceRec?.snapshotVersion).toBe(1);
    expect(aliceRec?.snapshot.displayName).toBe('Alice Original');
    expect(aliceRec?.snapshot.phoneE164).toBe('+919840000001');
    expect(aliceRec?.snapshot.attributes).toEqual({ city: 'Pune', tier: 'gold' });
    expect(aliceRec?.snapshot.sourceGroupIds).toEqual([groupA1Id, groupA2Id].sort());
    expect(aliceRec?.snapshot.consentStatusAtSnapshot).toBe('OPTED_IN');

    // 7. Audience status & exclusions endpoints + Tenant B isolation
    const audStatus = await request(app)
      .get(`/api/v1/campaigns/${campId}/audience`)
      .set('Cookie', toCookieHeader(ownerACookies));
    expect(audStatus.status).toBe(200);
    expect(audStatus.body.data.materializationStatus).toBe('COMPLETED');
    expect(audStatus.body.data.summary.materializedCount).toBe(2);

    const exclRes = await request(app)
      .get(`/api/v1/campaigns/${campId}/exclusions?reason=INVALID_PHONE`)
      .set('Cookie', toCookieHeader(ownerACookies));
    expect(exclRes.status).toBe(200);
    expect(exclRes.body.data.items).toHaveLength(1);
    expect(exclRes.body.data.items[0].reason).toBe('INVALID_PHONE');

    const tenantBExcl = await request(app)
      .get(`/api/v1/campaigns/${campId}/exclusions`)
      .set('Cookie', toCookieHeader(ownerBCookies));
    expect(tenantBExcl.status).toBe(404);

    // Zero messages sent
    expect(await adminDb.client.message.count({ where: { tenantId: tenantAId } })).toBe(msgBefore);
  });

  it('supports retry after interrupted materialization and bounded large-audience batch processing', async () => {
    const ownerACookies = await loginAs(ownerAEmail);

    // 1. Interrupted materialization retry: simulate FAILED state with 1 partial recipient row
    const retryGroup = await adminDb.client.contactGroup.create({
      data: { tenantId: tenantAId, name: `Retry Group ${suffix}` },
    });
    const [retryC1, retryC2] = await Promise.all([
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919841000001',
          name: 'Retry One',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919841000002',
          name: 'Retry Two',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
    ]);
    await adminDb.client.contactGroupMember.createMany({
      data: [
        { tenantId: tenantAId, groupId: retryGroup.id, contactId: retryC1.id },
        { tenantId: tenantAId, groupId: retryGroup.id, contactId: retryC2.id },
      ],
    });

    const retryCampRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: 'Interrupted Retry Campaign' });
    expect(retryCampRes.status).toBe(201);
    const retryCampId = retryCampRes.body.data.id as string;

    await adminDb.client.campaignRecipient.create({
      data: {
        tenantId: tenantAId,
        campaignId: retryCampId,
        contactId: retryC1.id,
        status: CampaignRecipientStatus.PENDING,
        snapshotVersion: 1,
        snapshotJson: { version: 1, contactId: retryC1.id, phoneE164: '+919841000001' },
      },
    });
    await adminDb.client.campaign.update({
      where: { id: retryCampId },
      data: { materializationStatus: CampaignMaterializationStatus.FAILED },
    });

    const retryMat = await request(app)
      .post(`/api/v1/campaigns/${retryCampId}/audience/materialize`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [retryGroup.id] });
    expect(retryMat.status).toBe(200);
    expect(retryMat.body.data.campaign.materializationStatus).toBe('COMPLETED');
    // retryC1 was preserved via skipDuplicates and retryC2 was materialized -> 2 total
    expect(retryMat.body.data.summary.materializedCount).toBe(2);

    // 2. Large-audience batch processing (35 contacts with batchSize=10 -> 4 batches)
    const batchGroup = await adminDb.client.contactGroup.create({
      data: { tenantId: tenantAId, name: `Batch 35 ${suffix}` },
    });
    const batchContacts = await Promise.all(
      Array.from({ length: 35 }, (_, i) =>
        adminDb.client.contact.create({
          data: {
            tenantId: tenantAId,
            phoneE164: `+91985000${String(i).padStart(4, '0')}`,
            name: `Batch User ${i}`,
            consentStatus: ConsentStatus.OPTED_IN,
          },
        }),
      ),
    );
    await adminDb.client.contactGroupMember.createMany({
      data: batchContacts.map((c) => ({
        tenantId: tenantAId,
        groupId: batchGroup.id,
        contactId: c.id,
      })),
    });

    const batchCampRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: 'Batched 35 Campaign' });
    expect(batchCampRes.status).toBe(201);
    const batchCampId = batchCampRes.body.data.id as string;

    const batchMat = await request(app)
      .post(`/api/v1/campaigns/${batchCampId}/audience/materialize`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [batchGroup.id], batchSize: 10 });
    expect(batchMat.status).toBe(200);
    expect(batchMat.body.data.summary).toMatchObject({
      selectedCount: 35,
      deduplicatedCount: 35,
      duplicateCount: 0,
      eligibleCount: 35,
      excludedCount: 0,
      materializedCount: 35,
      batchCount: 4,
    });
  });

  it('evaluates ConsentRecord history (whatsapp_marketing, all, transactional isolation, revocation, and fallback) identically in preview and materialize', async () => {
    const ownerACookies = await loginAs(ownerAEmail);
    const consentGroup = await adminDb.client.contactGroup.create({
      data: { tenantId: tenantAId, name: `Consent History Group ${suffix}` },
    });

    const t1 = new Date('2026-12-01T10:00:00.000Z');
    const t2 = new Date('2026-12-02T10:00:00.000Z');
    const t3 = new Date('2026-12-03T10:00:00.000Z');

    // 1. Contact OPTED_IN with newer whatsapp_marketing OPTED_OUT -> excluded CONSENT_OPTED_OUT
    const cMktOptOut = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919860000001',
        name: 'Mkt OptOut',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    await adminDb.client.consentRecord.createMany({
      data: [
        {
          tenantId: tenantAId,
          contactId: cMktOptOut.id,
          purpose: 'whatsapp_marketing',
          status: ConsentStatus.OPTED_IN,
          source: 'web',
          capturedAt: t1,
        },
        {
          tenantId: tenantAId,
          contactId: cMktOptOut.id,
          purpose: 'whatsapp_marketing',
          status: ConsentStatus.OPTED_OUT,
          source: 'webhook',
          capturedAt: t2,
        },
      ],
    });

    // 2. Contact OPTED_IN with newer `all` OPTED_OUT -> excluded CONSENT_OPTED_OUT
    const cAllOptOut = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919860000002',
        name: 'All OptOut',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    await adminDb.client.consentRecord.createMany({
      data: [
        {
          tenantId: tenantAId,
          contactId: cAllOptOut.id,
          purpose: 'whatsapp_marketing',
          status: ConsentStatus.OPTED_IN,
          source: 'web',
          capturedAt: t1,
        },
        {
          tenantId: tenantAId,
          contactId: cAllOptOut.id,
          purpose: 'all',
          status: ConsentStatus.OPTED_OUT,
          source: 'webhook',
          capturedAt: t3,
        },
      ],
    });

    // 3. Older OPTED_OUT followed by newer valid OPTED_IN -> eligible
    const cReOptIn = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919860000003',
        name: 'Re-Opted In',
        consentStatus: ConsentStatus.OPTED_OUT,
      },
    });
    await adminDb.client.consentRecord.createMany({
      data: [
        {
          tenantId: tenantAId,
          contactId: cReOptIn.id,
          purpose: 'whatsapp_marketing',
          status: ConsentStatus.OPTED_OUT,
          source: 'web',
          capturedAt: t1,
        },
        {
          tenantId: tenantAId,
          contactId: cReOptIn.id,
          purpose: 'whatsapp_marketing',
          status: ConsentStatus.OPTED_IN,
          source: 'web',
          capturedAt: t3,
        },
      ],
    });

    // 4. UNKNOWN consent with no ConsentRecord -> excluded CONSENT_UNKNOWN
    const cUnknownFallback = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919860000004',
        name: 'Unknown Fallback',
        consentStatus: ConsentStatus.UNKNOWN,
      },
    });

    // 5. OPTED_IN fallback with no ConsentRecord -> eligible
    const cOptInFallback = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919860000005',
        name: 'OptIn Fallback',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });

    // 6. Purpose-specific isolation: whatsapp_transactional OPTED_OUT does NOT block whatsapp_marketing OPTED_IN
    const cTxnOutMktIn = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919860000006',
        name: 'Txn Out Mkt In',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    await adminDb.client.consentRecord.createMany({
      data: [
        {
          tenantId: tenantAId,
          contactId: cTxnOutMktIn.id,
          purpose: 'whatsapp_marketing',
          status: ConsentStatus.OPTED_IN,
          source: 'web',
          capturedAt: t1,
        },
        {
          tenantId: tenantAId,
          contactId: cTxnOutMktIn.id,
          purpose: 'whatsapp_transactional',
          status: ConsentStatus.OPTED_OUT,
          source: 'web',
          capturedAt: t2,
        },
      ],
    });

    // 7. Purpose-specific isolation: whatsapp_transactional OPTED_IN does NOT satisfy marketing when Contact is UNKNOWN
    const cTxnInOnly = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919860000007',
        name: 'Txn In Only',
        consentStatus: ConsentStatus.UNKNOWN,
      },
    });
    await adminDb.client.consentRecord.create({
      data: {
        tenantId: tenantAId,
        contactId: cTxnInOnly.id,
        purpose: 'whatsapp_transactional',
        status: ConsentStatus.OPTED_IN,
        source: 'web',
        capturedAt: t2,
      },
    });

    await adminDb.client.contactGroupMember.createMany({
      data: [
        cMktOptOut,
        cAllOptOut,
        cReOptIn,
        cUnknownFallback,
        cOptInFallback,
        cTxnOutMktIn,
        cTxnInOnly,
      ].map((c) => ({
        tenantId: tenantAId,
        groupId: consentGroup.id,
        contactId: c.id,
      })),
    });

    const campRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: 'Consent History Campaign' });
    expect(campRes.status).toBe(201);
    const campId = campRes.body.data.id as string;

    const previewRes = await request(app)
      .post(`/api/v1/campaigns/${campId}/audience/preview`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [consentGroup.id] });
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.data).toMatchObject({
      selectedCount: 7,
      deduplicatedCount: 7,
      eligibleCount: 3,
      excludedCount: 4,
      exclusionsByReason: {
        INVALID_PHONE: 0,
        ARCHIVED_CONTACT: 0,
        CONSENT_OPTED_OUT: 2,
        CONSENT_UNKNOWN: 2,
      },
    });

    const matRes = await request(app)
      .post(`/api/v1/campaigns/${campId}/audience/materialize`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [consentGroup.id] });
    expect(matRes.status).toBe(200);
    expect(matRes.body.data.summary).toMatchObject({
      selectedCount: 7,
      deduplicatedCount: 7,
      eligibleCount: 3,
      excludedCount: 4,
      materializedCount: 3,
      exclusionsByReason: {
        INVALID_PHONE: 0,
        ARCHIVED_CONTACT: 0,
        CONSENT_OPTED_OUT: 2,
        CONSENT_UNKNOWN: 2,
      },
    });

    const recipients = await adminDb.client.campaignRecipient.findMany({
      where: { campaignId: campId },
      select: { contactId: true },
    });
    expect(recipients.map((r) => r.contactId).sort()).toEqual(
      [cReOptIn.id, cOptInFallback.id, cTxnOutMktIn.id].sort(),
    );
  });

  it('enforces DB-level snapshot immutability triggers, permits delivery status updates, and blocks cross-table recipient/exclusion overlap', async () => {
    const ownerACookies = await loginAs(ownerAEmail);
    const trigGroup = await adminDb.client.contactGroup.create({
      data: { tenantId: tenantAId, name: `Trigger Group ${suffix}` },
    });
    const [cEligible, cExcluded] = await Promise.all([
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919861000001',
          name: 'Trigger Eligible',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919861000002',
          name: 'Trigger Excluded',
          consentStatus: ConsentStatus.OPTED_OUT,
        },
      }),
    ]);
    await adminDb.client.contactGroupMember.createMany({
      data: [
        { tenantId: tenantAId, groupId: trigGroup.id, contactId: cEligible.id },
        { tenantId: tenantAId, groupId: trigGroup.id, contactId: cExcluded.id },
      ],
    });

    const campRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: 'Trigger Protection Campaign' });
    expect(campRes.status).toBe(201);
    const campId = campRes.body.data.id as string;

    const matRes = await request(app)
      .post(`/api/v1/campaigns/${campId}/audience/materialize`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [trigGroup.id] });
    expect(matRes.status).toBe(200);

    const recipient = await adminDb.client.campaignRecipient.findFirstOrThrow({
      where: { campaignId: campId, contactId: cEligible.id },
    });
    const exclusion = await adminDb.client.campaignAudienceExclusion.findFirstOrThrow({
      where: { campaignId: campId, contactId: cExcluded.id },
    });

    // 1. Trigger blocks snapshot_json & snapshot_version mutation
    await expect(
      appDb.withTenantContext(tenantAId, (tx) =>
        tx.campaignRecipient.update({
          where: { id: recipient.id },
          data: { snapshotJson: { tampered: true } },
        }),
      ),
    ).rejects.toThrow(/immutable/i);

    await expect(
      appDb.withTenantContext(tenantAId, (tx) =>
        tx.campaignRecipient.update({
          where: { id: recipient.id },
          data: { snapshotVersion: 99 },
        }),
      ),
    ).rejects.toThrow(/immutable/i);

    // 2. Trigger blocks exclusion mutation
    await expect(
      appDb.withTenantContext(tenantAId, (tx) =>
        tx.campaignAudienceExclusion.update({
          where: { id: exclusion.id },
          data: { detail: 'tampered' },
        }),
      ),
    ).rejects.toThrow(/immutable/i);

    // 3. Trigger allows legitimate delivery status & timestamp updates (for Phase 10.4)
    const updatedRecipient = await appDb.withTenantContext(tenantAId, (tx) =>
      tx.campaignRecipient.update({
        where: { id: recipient.id },
        data: {
          status: CampaignRecipientStatus.SENT,
          sentAt: new Date(),
        },
      }),
    );
    expect(updatedRecipient.status).toBe(CampaignRecipientStatus.SENT);

    // 4. Cross-table mutual exclusion trigger blocks inserting recipient into exclusions and vice versa
    await expect(
      appDb.withTenantContext(tenantAId, (tx) =>
        tx.campaignAudienceExclusion.create({
          data: {
            tenantId: tenantAId,
            campaignId: campId,
            contactId: cEligible.id,
            reason: 'CONSENT_OPTED_OUT',
            snapshotJson: {},
          },
        }),
      ),
    ).rejects.toThrow(/already exists in campaign_recipients/i);

    await expect(
      appDb.withTenantContext(tenantAId, (tx) =>
        tx.campaignRecipient.create({
          data: {
            tenantId: tenantAId,
            campaignId: campId,
            contactId: cExcluded.id,
            status: CampaignRecipientStatus.PENDING,
            snapshotVersion: 1,
            snapshotJson: {},
          },
        }),
      ),
    ).rejects.toThrow(/already exists in campaign_audience_exclusions/i);
  });

  it('handles durable bounded-batch materialization: pre-batch failure, mid-batch atomicity, post-batch crash recovery, eligibility change on retry, concurrent lease rejection, and expired lease takeover', async () => {
    const ownerACookies = await loginAs(ownerAEmail);
    const repo = new CampaignsRepository(appDb);
    const ownerMembership = await adminDb.client.tenantMembership.findFirstOrThrow({
      where: { tenantId: tenantAId, user: { email: ownerAEmail } },
      select: { userId: true },
    });
    const actorUserId = ownerMembership.userId;

    // Create 15 contacts in a group (with deterministic UUIDs/ordering, batchSize=10 -> 2 batches)
    const durGroup = await adminDb.client.contactGroup.create({
      data: { tenantId: tenantAId, name: `Durable Group ${suffix}` },
    });
    const durContacts = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        adminDb.client.contact.create({
          data: {
            tenantId: tenantAId,
            phoneE164: `+91986200${String(i).padStart(4, '0')}`,
            name: `Durable Contact ${i}`,
            consentStatus: i % 5 === 0 ? ConsentStatus.OPTED_OUT : ConsentStatus.OPTED_IN,
          },
        }),
      ),
    );
    await adminDb.client.contactGroupMember.createMany({
      data: durContacts.map((c) => ({
        tenantId: tenantAId,
        groupId: durGroup.id,
        contactId: c.id,
      })),
    });

    // Helper to create a fresh DRAFT campaign
    const createDraftCampaign = async (name: string): Promise<string> => {
      const res = await request(app)
        .post('/api/v1/campaigns')
        .set('Cookie', toCookieHeader(ownerACookies))
        .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
        .send({ name });
      expect(res.status).toBe(201);
      return res.body.data.id as string;
    };

    // Case 1: Failure before the first batch -> FAILED with observable error, 0 rows, then retry succeeds
    const preFailCampId = await createDraftCampaign('Pre-Batch Failure Campaign');
    await expect(
      repo.materializeAudience(
        tenantAId,
        actorUserId,
        preFailCampId,
        { groupIds: [durGroup.id], batchSize: 10 },
        undefined,
        {
          onBeforeFirstBatch: () => {
            throw new Error('Simulated pre-batch failure');
          },
        },
      ),
    ).rejects.toThrow('Simulated pre-batch failure');

    const preFailStatus = await repo.getAudienceStatus(tenantAId, preFailCampId);
    expect(preFailStatus.materializationStatus).toBe('FAILED');
    expect(preFailStatus.materializationError).toContain('Simulated pre-batch failure');
    expect(
      await adminDb.client.campaignRecipient.count({ where: { campaignId: preFailCampId } }),
    ).toBe(0);

    // Case 2: Failure between recipient and exclusion operations within batch 1 -> entire batch rolls back atomically
    const midBatchCampId = await createDraftCampaign('Mid-Batch Atomicity Campaign');
    await expect(
      repo.materializeAudience(
        tenantAId,
        actorUserId,
        midBatchCampId,
        { groupIds: [durGroup.id], batchSize: 10 },
        undefined,
        {
          onBetweenRecipientAndExclusion: (batchNum) => {
            if (batchNum === 1) {
              throw new Error('Simulated mid-batch crash');
            }
          },
        },
      ),
    ).rejects.toThrow('Simulated mid-batch crash');

    expect(
      await adminDb.client.campaignRecipient.count({ where: { campaignId: midBatchCampId } }),
    ).toBe(0);
    expect(
      await adminDb.client.campaignAudienceExclusion.count({
        where: { campaignId: midBatchCampId },
      }),
    ).toBe(0);
    expect((await repo.getAudienceStatus(tenantAId, midBatchCampId)).materializationStatus).toBe(
      'FAILED',
    );

    // Case 3: Failure after batch 1 commits + eligibility change before retry -> batch 1 preserved, retry completes accurately
    const postBatchCampId = await createDraftCampaign('Post-Batch Recovery Campaign');
    await expect(
      repo.materializeAudience(
        tenantAId,
        actorUserId,
        postBatchCampId,
        { groupIds: [durGroup.id], batchSize: 10 },
        undefined,
        {
          onAfterBatchCommit: (batchNum) => {
            if (batchNum === 1) {
              throw new Error('Simulated crash after batch 1 commit');
            }
          },
        },
      ),
    ).rejects.toThrow('Simulated crash after batch 1 commit');

    const committedRecAfterBatch1 = await adminDb.client.campaignRecipient.findMany({
      where: { campaignId: postBatchCampId },
      select: { contactId: true, snapshotJson: true },
    });
    const committedExclAfterBatch1 = await adminDb.client.campaignAudienceExclusion.findMany({
      where: { campaignId: postBatchCampId },
      select: { contactId: true },
    });
    expect(committedRecAfterBatch1.length + committedExclAfterBatch1.length).toBe(10);

    // Flip eligibility of an already-committed recipient in batch 1 AND an uncommitted contact from batch 2
    const alreadyCommittedRecContactId = committedRecAfterBatch1[0]!.contactId;
    const committedIdsSet = new Set([
      ...committedRecAfterBatch1.map((r) => r.contactId),
      ...committedExclAfterBatch1.map((e) => e.contactId),
    ]);
    const uncommittedContact = durContacts.find(
      (c) => !committedIdsSet.has(c.id) && c.consentStatus === ConsentStatus.OPTED_IN,
    )!;
    await adminDb.client.contact.updateMany({
      where: { id: { in: [alreadyCommittedRecContactId, uncommittedContact.id] } },
      data: { consentStatus: ConsentStatus.OPTED_OUT },
    });

    const recovered = await repo.materializeAudience(tenantAId, actorUserId, postBatchCampId, {
      groupIds: [durGroup.id],
      batchSize: 10,
    });
    expect(recovered.campaign.materializationStatus).toBe('COMPLETED');
    // Batch 1 recipient remained in campaign_recipients (not duplicated into exclusions) and snapshot was preserved
    const recAfterRecovery = await adminDb.client.campaignRecipient.findUnique({
      where: {
        campaignId_contactId: {
          campaignId: postBatchCampId,
          contactId: alreadyCommittedRecContactId,
        },
      },
    });
    expect(recAfterRecovery?.snapshotJson).toEqual(committedRecAfterBatch1[0]!.snapshotJson);
    expect(
      await adminDb.client.campaignAudienceExclusion.findUnique({
        where: {
          campaignId_contactId: {
            campaignId: postBatchCampId,
            contactId: alreadyCommittedRecContactId,
          },
        },
      }),
    ).toBeNull();
    // Uncommitted contact whose consent flipped to OPTED_OUT before retry was excluded
    expect(
      await adminDb.client.campaignAudienceExclusion.findUnique({
        where: {
          campaignId_contactId: {
            campaignId: postBatchCampId,
            contactId: uncommittedContact.id,
          },
        },
      }),
    ).not.toBeNull();
    // Final summary matches committed DB counts (15 total = materializedCount + excludedCount)
    expect(recovered.summary.materializedCount + recovered.summary.excludedCount).toBe(15);

    // Case 4: Active lease blocks concurrent materialization (409), expired lease allows safe takeover
    const leaseCampId = await createDraftCampaign('Lease Ownership Campaign');
    await adminDb.client.campaign.update({
      where: { id: leaseCampId },
      data: {
        materializationStatus: CampaignMaterializationStatus.IN_PROGRESS,
        materializationOwnerId: randomUUID(),
        materializationLeaseExpiresAt: new Date(Date.now() + 60_000),
      },
    });

    const blockedRes = await request(app)
      .post(`/api/v1/campaigns/${leaseCampId}/audience/materialize`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [durGroup.id], batchSize: 10 });
    expect(blockedRes.status).toBe(409);

    // Expire the lease -> retry safely takes over and completes
    await adminDb.client.campaign.update({
      where: { id: leaseCampId },
      data: {
        materializationLeaseExpiresAt: new Date(Date.now() - 5_000),
      },
    });
    const takeoverRes = await request(app)
      .post(`/api/v1/campaigns/${leaseCampId}/audience/materialize`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [durGroup.id], batchSize: 10 });
    expect(takeoverRes.status).toBe(200);
    expect(takeoverRes.body.data.campaign.materializationStatus).toBe('COMPLETED');
    expect(
      takeoverRes.body.data.summary.materializedCount + takeoverRes.body.data.summary.excludedCount,
    ).toBe(15);
  });

  it('AUD-1: serializes concurrent raw PostgreSQL inserts into campaign_recipients and campaign_audience_exclusions in both orders', async () => {
    const ownerACookies = await loginAs(ownerAEmail);
    const campRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: `Concurrent Disjoint ${suffix}` });
    expect(campRes.status).toBe(201);
    const campId = campRes.body.data.id as string;

    const [cOrder1, cOrder2] = await Promise.all([
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919863000001',
          name: 'Disjoint Order 1',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919863000002',
          name: 'Disjoint Order 2',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
    ]);

    const runConcurrentTx = async (
      delayStartMs: number,
      holdAfterInsertMs: number,
      sql: string,
      params: unknown[],
    ): Promise<{ ok: true } | { ok: false; message: string }> => {
      if (delayStartMs > 0) {
        await new Promise((r) => setTimeout(r, delayStartMs));
      }
      const client = new pg.Client({ connectionString: appUrl });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenantAId]);
        await client.query(sql, params);
        if (holdAfterInsertMs > 0) {
          await new Promise((r) => setTimeout(r, holdAfterInsertMs));
        }
        await client.query('COMMIT');
        return { ok: true };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      } finally {
        await client.end();
      }
    };

    // Order 1: Recipient first, Exclusion second
    const [res1A, res1B] = await Promise.all([
      runConcurrentTx(
        0,
        150,
        `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, contact_id, status, snapshot_version, snapshot_json, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'PENDING', 1, '{}'::jsonb, NOW())`,
        [randomUUID(), tenantAId, campId, cOrder1.id],
      ),
      runConcurrentTx(
        30,
        0,
        `INSERT INTO campaign_audience_exclusions (id, tenant_id, campaign_id, contact_id, reason, snapshot_json)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'CONSENT_OPTED_OUT', '{}'::jsonb)`,
        [randomUUID(), tenantAId, campId, cOrder1.id],
      ),
    ]);
    expect(res1A).toEqual({ ok: true });
    expect(res1B.ok).toBe(false);
    if (!res1B.ok) {
      expect(res1B.message).toMatch(/already exists in campaign_recipients/i);
    }

    // Order 2 (reverse): Exclusion first, Recipient second
    const [res2A, res2B] = await Promise.all([
      runConcurrentTx(
        0,
        150,
        `INSERT INTO campaign_audience_exclusions (id, tenant_id, campaign_id, contact_id, reason, snapshot_json)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'CONSENT_OPTED_OUT', '{}'::jsonb)`,
        [randomUUID(), tenantAId, campId, cOrder2.id],
      ),
      runConcurrentTx(
        30,
        0,
        `INSERT INTO campaign_recipients (id, tenant_id, campaign_id, contact_id, status, snapshot_version, snapshot_json, updated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'PENDING', 1, '{}'::jsonb, NOW())`,
        [randomUUID(), tenantAId, campId, cOrder2.id],
      ),
    ]);
    expect(res2A).toEqual({ ok: true });
    expect(res2B.ok).toBe(false);
    if (!res2B.ok) {
      expect(res2B.message).toMatch(/already exists in campaign_audience_exclusions/i);
    }
  });

  it('AUD-2 & AUD-3: handles cursor-contact group deletion between batches, stale owner after lease takeover, and crash after last batch before COMPLETED', async () => {
    const ownerACookies = await loginAs(ownerAEmail);
    const repo = new CampaignsRepository(appDb);
    const ownerMembership = await adminDb.client.tenantMembership.findFirstOrThrow({
      where: { tenantId: tenantAId, user: { email: ownerAEmail } },
      select: { userId: true },
    });
    const actorUserId = ownerMembership.userId;

    // 1. AUD-2: Keyset pagination with deletion of cursor contact's group membership between batches
    const keysetGroup = await adminDb.client.contactGroup.create({
      data: { tenantId: tenantAId, name: `Keyset Group ${suffix}` },
    });
    const keysetContacts = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        adminDb.client.contact.create({
          data: {
            tenantId: tenantAId,
            phoneE164: `+91986400${String(i).padStart(4, '0')}`,
            name: `Keyset Contact ${i}`,
            consentStatus: ConsentStatus.OPTED_IN,
          },
        }),
      ),
    );
    await adminDb.client.contactGroupMember.createMany({
      data: keysetContacts.map((c) => ({
        tenantId: tenantAId,
        groupId: keysetGroup.id,
        contactId: c.id,
      })),
    });
    const allSortedIds = keysetContacts.map((c) => c.id).sort();
    const batch1LastContactId = allSortedIds[9]!; // 10th contact (cursor after batch 1)
    const batch2FirstContactId = allSortedIds[10]!; // 11th contact (must NOT be skipped!)

    const keysetCampRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: `Keyset Campaign ${suffix}` });
    expect(keysetCampRes.status).toBe(201);
    const keysetCampId = keysetCampRes.body.data.id as string;

    const keysetResult = await repo.materializeAudience(
      tenantAId,
      actorUserId,
      keysetCampId,
      { groupIds: [keysetGroup.id], batchSize: 10 },
      undefined,
      {
        onAfterBatchCommit: async (batchNum) => {
          if (batchNum === 1) {
            await adminDb.client.contactGroupMember.deleteMany({
              where: {
                tenantId: tenantAId,
                groupId: keysetGroup.id,
                contactId: batch1LastContactId,
              },
            });
          }
        },
      },
    );
    expect(keysetResult.campaign.materializationStatus).toBe('COMPLETED');
    expect(keysetResult.summary.materializedCount).toBe(12);
    expect(
      await adminDb.client.campaignRecipient.findUnique({
        where: {
          campaignId_contactId: { campaignId: keysetCampId, contactId: batch2FirstContactId },
        },
      }),
    ).not.toBeNull();

    // 2. AUD-3A: Stale owner after lease takeover
    const staleCampRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: `Stale Owner Campaign ${suffix}` });
    expect(staleCampRes.status).toBe(201);
    const staleCampId = staleCampRes.body.data.id as string;

    await expect(
      repo.materializeAudience(
        tenantAId,
        actorUserId,
        staleCampId,
        { groupIds: [keysetGroup.id], batchSize: 10 },
        undefined,
        {
          leaseDurationMs: 40,
          onAfterBatchCommit: async (batchNum) => {
            if (batchNum === 1) {
              await new Promise((r) => setTimeout(r, 80));
              // Owner B takes over expired lease and completes materialization
              const ownerBResult = await repo.materializeAudience(
                tenantAId,
                actorUserId,
                staleCampId,
                { groupIds: [keysetGroup.id], batchSize: 10 },
              );
              expect(ownerBResult.campaign.materializationStatus).toBe('COMPLETED');
            }
          },
        },
      ),
    ).rejects.toThrow(/ownership lost/i);

    // Verify Owner A's failure handler did NOT clobber Owner B's COMPLETED state
    const staleAfter = await repo.getAudienceStatus(tenantAId, staleCampId);
    expect(staleAfter.materializationStatus).toBe('COMPLETED');
    expect(staleAfter.materializationError).toBeNull();
    expect(staleAfter.materializationLeaseExpiresAt).toBeNull();

    // 3. AUD-3B: Crash after last batch commits but before COMPLETED finalization
    const postLastCampRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: `Post-Last-Batch Crash ${suffix}` });
    expect(postLastCampRes.status).toBe(201);
    const postLastCampId = postLastCampRes.body.data.id as string;

    await expect(
      repo.materializeAudience(
        tenantAId,
        actorUserId,
        postLastCampId,
        { groupIds: [keysetGroup.id], batchSize: 10 },
        undefined,
        {
          onAfterBatchCommit: (batchNum) => {
            if (batchNum === 2) {
              throw new Error('Simulated crash after final batch commit');
            }
          },
        },
      ),
    ).rejects.toThrow('Simulated crash after final batch commit');

    expect(
      await adminDb.client.campaignRecipient.count({ where: { campaignId: postLastCampId } }),
    ).toBe(11);
    const recoveredLast = await repo.materializeAudience(tenantAId, actorUserId, postLastCampId, {
      groupIds: [keysetGroup.id],
      batchSize: 10,
    });
    expect(recoveredLast.campaign.materializationStatus).toBe('COMPLETED');
    expect(recoveredLast.summary.materializedCount).toBe(11);
    const finalStatus = await repo.getAudienceStatus(tenantAId, postLastCampId);
    expect(finalStatus.materializationLeaseExpiresAt).toBeNull();
    expect(finalStatus.materializationError).toBeNull();
  });

  it('respects older marketing OPTED_OUT even with >50 newer transactional consent records and deterministic equal-timestamp tie-breaking', async () => {
    const ownerACookies = await loginAs(ownerAEmail);
    const crowdGroup = await adminDb.client.contactGroup.create({
      data: { tenantId: tenantAId, name: `Crowded Consent ${suffix}` },
    });

    const cCrowded = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919865000001',
        name: 'Crowded Marketing OptOut',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    const oldDate = new Date('2026-11-01T10:00:00.000Z');
    await adminDb.client.consentRecord.create({
      data: {
        tenantId: tenantAId,
        contactId: cCrowded.id,
        purpose: 'whatsapp_marketing',
        status: ConsentStatus.OPTED_OUT,
        source: 'webhook',
        capturedAt: oldDate,
      },
    });
    // Insert 55 newer transactional records (more than legacy take: 50)
    await adminDb.client.consentRecord.createMany({
      data: Array.from({ length: 55 }, (_, i) => ({
        tenantId: tenantAId,
        contactId: cCrowded.id,
        purpose: 'whatsapp_transactional',
        status: ConsentStatus.OPTED_IN,
        source: 'api',
        capturedAt: new Date(oldDate.getTime() + (i + 1) * 60_000),
      })),
    });

    // Equal timestamp tie-breaking: two records with identical capturedAt & createdAt -> highest UUID id wins
    const cTie = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919865000002',
        name: 'Equal Timestamp Tie',
        consentStatus: ConsentStatus.UNKNOWN,
      },
    });
    const sameTime = new Date('2026-12-01T12:00:00.000Z');
    const lowUuid = '00000000-0000-4000-8000-000000000001';
    const highUuid = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    await adminDb.client.consentRecord.createMany({
      data: [
        {
          id: lowUuid,
          tenantId: tenantAId,
          contactId: cTie.id,
          purpose: 'whatsapp_marketing',
          status: ConsentStatus.OPTED_IN,
          source: 'web',
          capturedAt: sameTime,
          createdAt: sameTime,
        },
        {
          id: highUuid,
          tenantId: tenantAId,
          contactId: cTie.id,
          purpose: 'whatsapp_marketing',
          status: ConsentStatus.OPTED_OUT,
          source: 'webhook',
          capturedAt: sameTime,
          createdAt: sameTime,
        },
      ],
    });

    await adminDb.client.contactGroupMember.createMany({
      data: [
        { tenantId: tenantAId, groupId: crowdGroup.id, contactId: cCrowded.id },
        { tenantId: tenantAId, groupId: crowdGroup.id, contactId: cTie.id },
      ],
    });

    const campRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: `Crowded Consent Campaign ${suffix}` });
    expect(campRes.status).toBe(201);
    const campId = campRes.body.data.id as string;

    const previewRes = await request(app)
      .post(`/api/v1/campaigns/${campId}/audience/preview`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [crowdGroup.id] });
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.data).toMatchObject({
      eligibleCount: 0,
      excludedCount: 2,
      exclusionsByReason: {
        CONSENT_OPTED_OUT: 2,
      },
    });

    const matRes = await request(app)
      .post(`/api/v1/campaigns/${campId}/audience/materialize`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [crowdGroup.id] });
    expect(matRes.status).toBe(200);
    expect(matRes.body.data.summary).toMatchObject({
      eligibleCount: 0,
      excludedCount: 2,
      materializedCount: 0,
      exclusionsByReason: {
        CONSENT_OPTED_OUT: 2,
      },
    });

    // Also verify Contacts suppression endpoint & Messages marketing send respect the >50-record OPTED_OUT
    const supRes = await request(app)
      .get(`/api/v1/contacts/${cCrowded.id}/suppression`)
      .set('Cookie', toCookieHeader(ownerACookies));
    expect(supRes.status).toBe(200);
    expect(supRes.body.data.marketingAllowed).toBe(false);

    const msgRes = await request(app)
      .post('/api/v1/messages/text')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ contactId: cCrowded.id, body: 'Promo', purpose: 'whatsapp_marketing' });
    expect(msgRes.status).toBe(422);
    expect(msgRes.body.error.code).toBe('RECIPIENT_OPTED_OUT');
  });
});
