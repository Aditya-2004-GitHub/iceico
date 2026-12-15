import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CampaignRecipientStatus,
  CampaignStatus,
  ConsentStatus,
  createDatabaseService,
  type DatabaseService,
  MembershipStatus,
  TemplateStatus,
  UserStatus,
} from '@whatsapp-saas/database';
import { createApp } from '../app.js';
import { parseApiEnv } from '../config/env.js';
import { createLogger } from '../common/logger/logger.js';
import { hashPassword } from '../modules/auth/auth.crypto.js';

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

describe('Phase 10.1: Campaign Database Architecture & APIs Integration', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let authAuditDb: DatabaseService;
  let platformAdminDb: DatabaseService;
  let ingestDb: DatabaseService;
  let app: ReturnType<typeof createApp>;

  const suffix = randomUUID().slice(0, 8);
  const password = 'CampPass!2026';
  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];

  let tenantAId = '';
  let tenantBId = '';
  let ownerAEmail = '';
  let agentAEmail = '';
  let ownerBEmail = '';
  let approvedTemplateAId = '';
  let draftTemplateAId = '';
  let templateBId = '';
  let contactA1Id = '';
  let contactA2Id = '';

  beforeAll(async () => {
    const env = parseApiEnv();
    const logger = createLogger('silent', 'api-phase10-1-test');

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
    const agentRole = await adminDb.client.role.findFirstOrThrow({
      where: { tenantId: null, name: 'Agent' },
    });

    const [tenantA, tenantB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `Camp Tenant A ${suffix}`, slug: `camp-a-${suffix}`, planId: plan.id },
      }),
      adminDb.client.tenant.create({
        data: { name: `Camp Tenant B ${suffix}`, slug: `camp-b-${suffix}`, planId: plan.id },
      }),
    ]);
    tenantAId = tenantA.id;
    tenantBId = tenantB.id;
    createdTenantIds.push(tenantAId, tenantBId);

    const passwordHash = await hashPassword(password);
    ownerAEmail = `camp_owner_a_${suffix}@example.com`;
    agentAEmail = `camp_agent_a_${suffix}@example.com`;
    ownerBEmail = `camp_owner_b_${suffix}@example.com`;

    const [ownerA, agentA, ownerB] = await Promise.all([
      adminDb.client.user.create({
        data: {
          email: ownerAEmail,
          passwordHash,
          name: 'Owner A',
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
      adminDb.client.user.create({
        data: {
          email: agentAEmail,
          passwordHash,
          name: 'Agent A',
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
      adminDb.client.user.create({
        data: {
          email: ownerBEmail,
          passwordHash,
          name: 'Owner B',
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
    ]);
    createdUserIds.push(ownerA.id, agentA.id, ownerB.id);

    await adminDb.client.tenantMembership.createMany({
      data: [
        {
          tenantId: tenantAId,
          userId: ownerA.id,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
        {
          tenantId: tenantAId,
          userId: agentA.id,
          roleId: agentRole.id,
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

    const [wabaA, wabaB] = await Promise.all([
      adminDb.client.whatsappBusinessAccount.create({
        data: {
          tenantId: tenantAId,
          metaWabaId: `p10_waba_a_${suffix}`,
          displayName: 'Camp WABA A',
          status: 'CONNECTED',
        },
      }),
      adminDb.client.whatsappBusinessAccount.create({
        data: {
          tenantId: tenantBId,
          metaWabaId: `p10_waba_b_${suffix}`,
          displayName: 'Camp WABA B',
          status: 'CONNECTED',
        },
      }),
    ]);

    const [tplApprovedA, tplDraftA, tplB] = await Promise.all([
      adminDb.client.messageTemplate.create({
        data: {
          tenantId: tenantAId,
          wabaId: wabaA.id,
          name: `promo_approved_${suffix}`,
          language: 'en_US',
          category: 'MARKETING',
          status: TemplateStatus.APPROVED,
        },
      }),
      adminDb.client.messageTemplate.create({
        data: {
          tenantId: tenantAId,
          wabaId: wabaA.id,
          name: `promo_draft_${suffix}`,
          language: 'en_US',
          category: 'MARKETING',
          status: TemplateStatus.DRAFT,
        },
      }),
      adminDb.client.messageTemplate.create({
        data: {
          tenantId: tenantBId,
          wabaId: wabaB.id,
          name: `promo_b_${suffix}`,
          language: 'en_US',
          category: 'MARKETING',
          status: TemplateStatus.APPROVED,
        },
      }),
    ]);
    approvedTemplateAId = tplApprovedA.id;
    draftTemplateAId = tplDraftA.id;
    templateBId = tplB.id;

    const [c1, c2] = await Promise.all([
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919830000001',
          name: 'Camp Contact 1',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: '+919830000002',
          name: 'Camp Contact 2',
          consentStatus: ConsentStatus.UNKNOWN,
        },
      }),
    ]);
    contactA1Id = c1.id;
    contactA2Id = c2.id;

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

  it('rejects unauthenticated requests and enforces campaigns:read / campaigns:write RBAC', async () => {
    const unauth = await request(app).get('/api/v1/campaigns');
    expect(unauth.status).toBe(401);

    const agentCookies = await loginAs(agentAEmail);
    const agentRead = await request(app)
      .get('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(agentCookies));
    expect(agentRead.status).toBe(403);

    const agentWrite = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(agentCookies))
      .set('X-CSRF-Token', agentCookies['wa_csrf']!)
      .send({ name: 'Unauthorized Campaign' });
    expect(agentWrite.status).toBe(403);
  });

  it('validates inputs, creates/lists/filters/updates/deletes drafts, enforces transitions, and isolates tenants', async () => {
    const ownerACookies = await loginAs(ownerAEmail);
    const ownerBCookies = await loginAs(ownerBEmail);
    const initialMessagesCount = await adminDb.client.message.count({
      where: { tenantId: tenantAId },
    });

    // 1. Validation & cross-tenant template rejection
    const emptyName = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: '   ' });
    expect(emptyName.status).toBe(400);

    const crossTpl = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: 'Cross Tenant Template', templateId: templateBId });
    expect(crossTpl.status).toBe(404);

    // 2. Create draft campaigns (with and without templateId)
    const draftRes1 = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({
        name: 'Winter Promo Blast',
        description: 'Holiday campaign draft',
        campaignType: 'BROADCAST',
        config: { groupIds: [] },
      });
    expect(draftRes1.status).toBe(201);
    const camp1Id = draftRes1.body.data.id as string;
    expect(draftRes1.body.data.status).toBe('DRAFT');
    expect(draftRes1.body.data.templateId).toBeNull();

    const draftRes2 = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({
        name: 'Spring Followup',
        description: 'Scheduled campaign draft',
        campaignType: 'SCHEDULED',
        templateId: draftTemplateAId,
      });
    expect(draftRes2.status).toBe(201);
    const camp2Id = draftRes2.body.data.id as string;

    // 3. List with pagination, search & status filter
    const page1 = await request(app)
      .get('/api/v1/campaigns?limit=1')
      .set('Cookie', toCookieHeader(ownerACookies));
    expect(page1.status).toBe(200);
    expect(page1.body.data.items).toHaveLength(1);
    expect(page1.body.data.hasMore).toBe(true);

    const page2 = await request(app)
      .get(`/api/v1/campaigns?limit=1&cursor=${page1.body.data.nextCursor}`)
      .set('Cookie', toCookieHeader(ownerACookies));
    expect(page2.status).toBe(200);
    expect(page2.body.data.items).toHaveLength(1);
    expect(page2.body.data.items[0].id).not.toBe(page1.body.data.items[0].id);

    const searchRes = await request(app)
      .get('/api/v1/campaigns?search=Winter&status=DRAFT')
      .set('Cookie', toCookieHeader(ownerACookies));
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.data.items).toHaveLength(1);
    expect(searchRes.body.data.items[0].id).toBe(camp1Id);

    // 4. Tenant B isolation across GET, PATCH, DELETE, recipients, stats
    const bList = await request(app)
      .get('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerBCookies));
    expect(bList.status).toBe(200);
    expect(bList.body.data.items).toHaveLength(0);

    for (const reqPromise of [
      request(app).get(`/api/v1/campaigns/${camp1Id}`).set('Cookie', toCookieHeader(ownerBCookies)),
      request(app)
        .get(`/api/v1/campaigns/${camp1Id}/recipients`)
        .set('Cookie', toCookieHeader(ownerBCookies)),
      request(app)
        .get(`/api/v1/campaigns/${camp1Id}/stats`)
        .set('Cookie', toCookieHeader(ownerBCookies)),
      request(app)
        .patch(`/api/v1/campaigns/${camp1Id}`)
        .set('Cookie', toCookieHeader(ownerBCookies))
        .set('X-CSRF-Token', ownerBCookies['wa_csrf']!)
        .send({ name: 'Hijacked' }),
      request(app)
        .delete(`/api/v1/campaigns/${camp1Id}`)
        .set('Cookie', toCookieHeader(ownerBCookies))
        .set('X-CSRF-Token', ownerBCookies['wa_csrf']!),
    ]) {
      const res = await reqPromise;
      expect(res.status).toBe(404);
    }

    // 5. Invalid status transitions & scheduling rules
    const invalidTransition = await request(app)
      .patch(`/api/v1/campaigns/${camp1Id}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ status: 'COMPLETED' });
    expect(invalidTransition.status).toBe(400);

    // Scheduling with DRAFT template fails; updating to APPROVED + future scheduledAt succeeds
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const unapprovedSchedule = await request(app)
      .patch(`/api/v1/campaigns/${camp2Id}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ status: 'SCHEDULED', scheduledAt: futureIso });
    expect(unapprovedSchedule.status).toBe(400);

    const scheduledRes = await request(app)
      .patch(`/api/v1/campaigns/${camp2Id}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ templateId: approvedTemplateAId, scheduledAt: futureIso, status: 'SCHEDULED' });
    expect(scheduledRes.status).toBe(200);
    expect(scheduledRes.body.data.status).toBe('SCHEDULED');

    // Non-draft campaign cannot be edited or deleted
    const editNonDraft = await request(app)
      .patch(`/api/v1/campaigns/${camp2Id}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: 'Tampered Scheduled' });
    expect(editNonDraft.status).toBe(409);

    const deleteNonDraft = await request(app)
      .delete(`/api/v1/campaigns/${camp2Id}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!);
    expect(deleteNonDraft.status).toBe(409);

    // 6. Recipients & Stats + deletion restriction when recipients exist
    await adminDb.client.campaignRecipient.createMany({
      data: [
        {
          tenantId: tenantAId,
          campaignId: camp1Id,
          contactId: contactA1Id,
          status: CampaignRecipientStatus.PENDING,
        },
        {
          tenantId: tenantAId,
          campaignId: camp1Id,
          contactId: contactA2Id,
          status: CampaignRecipientStatus.SKIPPED,
          errorCode: 'CONSENT_UNKNOWN',
        },
      ],
    });

    const recipientsRes = await request(app)
      .get(`/api/v1/campaigns/${camp1Id}/recipients?limit=1`)
      .set('Cookie', toCookieHeader(ownerACookies));
    expect(recipientsRes.status).toBe(200);
    expect(recipientsRes.body.data.items).toHaveLength(1);
    expect(recipientsRes.body.data.hasMore).toBe(true);

    const statsRes = await request(app)
      .get(`/api/v1/campaigns/${camp1Id}/stats`)
      .set('Cookie', toCookieHeader(ownerACookies));
    expect(statsRes.status).toBe(200);
    expect(statsRes.body.data.totalRecipients).toBe(2);
    expect(statsRes.body.data.byStatus.PENDING).toBe(1);
    expect(statsRes.body.data.byStatus.SKIPPED).toBe(1);

    const deleteWithRecipients = await request(app)
      .delete(`/api/v1/campaigns/${camp1Id}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!);
    expect(deleteWithRecipients.status).toBe(409);

    // 7. Empty DRAFT campaign deletes cleanly
    const deletableDraft = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: 'Disposable Draft' });
    expect(deletableDraft.status).toBe(201);

    const deleteOk = await request(app)
      .delete(`/api/v1/campaigns/${deletableDraft.body.data.id}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!);
    expect(deleteOk.status).toBe(200);

    // Confirm zero messages were created/dispatched in Phase 10.1
    expect(await adminDb.client.message.count({ where: { tenantId: tenantAId } })).toBe(
      initialMessagesCount,
    );
  });

  it('enforces audit corrections: rejects internal statuses on PATCH, serializes concurrent transitions, validates scheduledAt, and normalizes legacy CANCELED', async () => {
    const ownerACookies = await loginAs(ownerAEmail);

    // Finding 3: Past scheduledAt rejected on creation; valid future accepted; null clears scheduledAt
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const futureIso = new Date(Date.now() + 3600_000).toISOString();

    const pastCreate = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: 'Past Create', scheduledAt: pastIso });
    expect(pastCreate.status).toBe(400);

    const futureCreate = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ name: 'Future Draft', templateId: approvedTemplateAId, scheduledAt: futureIso });
    expect(futureCreate.status).toBe(201);
    const draftId = futureCreate.body.data.id as string;
    expect(futureCreate.body.data.scheduledAt).not.toBeNull();

    const pastUpdate = await request(app)
      .patch(`/api/v1/campaigns/${draftId}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ scheduledAt: pastIso });
    expect(pastUpdate.status).toBe(400);

    const clearSchedule = await request(app)
      .patch(`/api/v1/campaigns/${draftId}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ scheduledAt: null });
    expect(clearSchedule.status).toBe(200);
    expect(clearSchedule.body.data.scheduledAt).toBeNull();

    // Finding 1: Public PATCH rejects every internal worker/dispatch status
    for (const internalStatus of [
      'QUEUED',
      'RUNNING',
      'PAUSED',
      'COMPLETED',
      'FAILED',
      'UNKNOWN',
    ]) {
      const res = await request(app)
        .patch(`/api/v1/campaigns/${draftId}`)
        .set('Cookie', toCookieHeader(ownerACookies))
        .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
        .send({ status: internalStatus });
      expect(res.status).toBe(400);
    }

    // Finding 2: Concurrent competing transitions from DRAFT -> strictly one succeeds ([200, 409])
    const [raceA, raceB] = await Promise.all([
      request(app)
        .patch(`/api/v1/campaigns/${draftId}`)
        .set('Cookie', toCookieHeader(ownerACookies))
        .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
        .send({ name: 'Race Winner A', status: 'SCHEDULED', scheduledAt: futureIso }),
      request(app)
        .patch(`/api/v1/campaigns/${draftId}`)
        .set('Cookie', toCookieHeader(ownerACookies))
        .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
        .send({ name: 'Race Winner B', status: 'SCHEDULED', scheduledAt: futureIso }),
    ]);

    expect([raceA.status, raceB.status].sort()).toEqual([200, 409]);

    // Cancel the scheduled campaign, then prove a cancelled campaign cannot become SCHEDULED
    const cancelRes = await request(app)
      .patch(`/api/v1/campaigns/${draftId}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ status: 'CANCELLED' });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.status).toBe('CANCELLED');

    const reschedAfterCancel = await request(app)
      .patch(`/api/v1/campaigns/${draftId}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ status: 'SCHEDULED', scheduledAt: futureIso });
    expect([400, 409]).toContain(reschedAfterCancel.status);

    // Finding 4: Legacy CANCELED record is normalized to CANCELLED and included in ?status=CANCELLED
    const legacyCampaign = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `Legacy Canceled ${suffix}`,
        status: CampaignStatus.CANCELED,
      },
    });
    await adminDb.client.campaignRecipient.create({
      data: {
        tenantId: tenantAId,
        campaignId: legacyCampaign.id,
        contactId: contactA1Id,
        status: CampaignRecipientStatus.CANCELLED,
      },
    });

    const listCancelled = await request(app)
      .get('/api/v1/campaigns?status=CANCELLED')
      .set('Cookie', toCookieHeader(ownerACookies));
    expect(listCancelled.status).toBe(200);
    const foundLegacy = (
      listCancelled.body.data.items as Array<{ id: string; status: string }>
    ).find((c) => c.id === legacyCampaign.id);
    expect(foundLegacy).toBeDefined();
    expect(foundLegacy?.status).toBe('CANCELLED');

    const legacyStats = await request(app)
      .get(`/api/v1/campaigns/${legacyCampaign.id}/stats`)
      .set('Cookie', toCookieHeader(ownerACookies));
    expect(legacyStats.status).toBe(200);
    expect(legacyStats.body.data.totalRecipients).toBe(1);
    expect(legacyStats.body.data.byStatus.CANCELLED).toBe(1);
  });

  it('requires a valid same-tenant IMAGE mediaAssetId when scheduling an IMAGE-header template campaign', async () => {
    const ownerACookies = await loginAs(ownerAEmail);
    const wabaA = await adminDb.client.whatsappBusinessAccount.findFirstOrThrow({
      where: { tenantId: tenantAId },
    });
    const imgTpl = await adminDb.client.messageTemplate.create({
      data: {
        tenantId: tenantAId,
        wabaId: wabaA.id,
        metaTemplateId: `meta-img-hdr-${suffix}`,
        name: `img_hdr_${suffix}`,
        language: 'en_US',
        category: 'MARKETING',
        status: TemplateStatus.APPROVED,
        componentsJson: [
          { type: 'HEADER', format: 'IMAGE' },
          { type: 'BODY', text: 'Promo body' },
        ],
      },
    });
    const assetA = await adminDb.client.mediaAsset.create({
      data: {
        tenantId: tenantAId,
        mediaType: 'IMAGE',
        origin: 'USER_UPLOAD',
        mimeType: 'image/png',
        originalFilename: 'hdr.png',
        storageKey: `tenants/${tenantAId}/hdr-${suffix}.png`,
        fileSize: 100,
        checksumSha256: `sha-a-${suffix}`,
        processingStatus: 'READY',
        scanStatus: 'SKIPPED',
      },
    });
    const assetB = await adminDb.client.mediaAsset.create({
      data: {
        tenantId: tenantBId,
        mediaType: 'IMAGE',
        origin: 'USER_UPLOAD',
        mimeType: 'image/png',
        originalFilename: 'hdr-b.png',
        storageKey: `tenants/${tenantBId}/hdr-${suffix}.png`,
        fileSize: 100,
        checksumSha256: `sha-b-${suffix}`,
        processingStatus: 'READY',
        scanStatus: 'SKIPPED',
      },
    });

    const futureIso = new Date(Date.now() + 3_600_000).toISOString();

    // Cross-tenant headerMediaAssetId rejected on create -> 422
    const crossCreate = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({
        name: 'Cross Header Img',
        campaignType: 'SCHEDULED',
        templateId: imgTpl.id,
        scheduledAt: futureIso,
        config: { headerMediaAssetId: assetB.id },
      });
    expect(crossCreate.status).toBe(422);

    // Draft without header image succeeds, but scheduling without it returns 422
    const draftRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({
        name: 'Missing Header Img',
        campaignType: 'SCHEDULED',
        templateId: imgTpl.id,
        scheduledAt: futureIso,
      });
    expect(draftRes.status).toBe(201);
    const campId = draftRes.body.data.id as string;

    const schedWithoutImg = await request(app)
      .patch(`/api/v1/campaigns/${campId}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ status: 'SCHEDULED', scheduledAt: futureIso });
    expect(schedWithoutImg.status).toBe(422);

    // Scheduling with valid same-tenant IMAGE asset succeeds and persists headerMediaAssetId
    const schedWithImg = await request(app)
      .patch(`/api/v1/campaigns/${campId}`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({
        status: 'SCHEDULED',
        scheduledAt: futureIso,
        config: { headerMediaAssetId: assetA.id },
      });
    expect(schedWithImg.status).toBe(200);
    expect(schedWithImg.body.data.status).toBe('SCHEDULED');
    expect(schedWithImg.body.data.config.headerMediaAssetId).toBe(assetA.id);
  });
});
