import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CampaignMaterializationStatus,
  CampaignRecipientStatus,
  CampaignStatus,
  ConsentStatus,
  createDatabaseService,
  type DatabaseService,
  MembershipStatus,
  TemplateStatus,
  UserStatus,
  WabaStatus,
} from '@whatsapp-saas/database';
import { createApp } from '../app.js';
import { parseApiEnv } from '../config/env.js';
import { createLogger } from '../common/logger/logger.js';
import { hashPassword } from '../modules/auth/auth.crypto.js';
import { CampaignsRepository } from '../modules/campaigns/campaigns.repository.js';
import type { CampaignDispatchDispatcher } from '../modules/campaigns/campaigns.dispatcher.js';
import { MessagesRepository } from '../modules/messages/messages.repository.js';
import type { OutboundMessageDispatcher } from '../modules/messages/messages.dispatcher.js';
import { runTenantRecoverySweep } from '../recovery.js';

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

describe('Phase 10.4.2: Durable Campaign Dispatch Engine (Non-Sending) API Integration', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let authAuditDb: DatabaseService;
  let platformAdminDb: DatabaseService;
  let ingestDb: DatabaseService;
  let app: ReturnType<typeof createApp>;

  const suffix = randomUUID().slice(0, 8);
  const password = 'DispPass!2026';
  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];
  const dispatchEnqueueMock = vi.fn().mockResolvedValue(undefined);
  const outboundEnqueueMock = vi.fn().mockResolvedValue(undefined);

  let tenantAId = '';
  let tenantBId = '';
  let ownerAEmail = '';
  let ownerBEmail = '';
  let approvedTplId = '';
  let unapprovedTplId = '';
  let mediaTplId = '';
  let groupAId = '';

  beforeAll(async () => {
    const env = parseApiEnv();
    const logger = createLogger('silent', 'api-phase10-4-2-test');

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
        data: { name: `Disp Tenant A ${suffix}`, slug: `disp-a-${suffix}`, planId: plan.id },
      }),
      adminDb.client.tenant.create({
        data: { name: `Disp Tenant B ${suffix}`, slug: `disp-b-${suffix}`, planId: plan.id },
      }),
    ]);
    tenantAId = tenantA.id;
    tenantBId = tenantB.id;
    createdTenantIds.push(tenantAId, tenantBId);

    const passwordHash = await hashPassword(password);
    ownerAEmail = `disp-a-${suffix}@example.com`;
    ownerBEmail = `disp-b-${suffix}@example.com`;
    const [userA, userB] = await Promise.all([
      adminDb.client.user.create({
        data: {
          email: ownerAEmail,
          name: 'Disp Owner A',
          passwordHash,
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
      adminDb.client.user.create({
        data: {
          email: ownerBEmail,
          name: 'Disp Owner B',
          passwordHash,
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
    ]);
    createdUserIds.push(userA.id, userB.id);

    await adminDb.client.tenantMembership.createMany({
      data: [
        {
          tenantId: tenantAId,
          userId: userA.id,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
        {
          tenantId: tenantBId,
          userId: userB.id,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
      ],
    });

    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenantAId,
        metaWabaId: `waba-disp-${suffix}`,
        displayName: 'Disp WABA',
        status: WabaStatus.CONNECTED,
      },
    });

    const [approvedTpl, unapprovedTpl, mediaTpl] = await Promise.all([
      adminDb.client.messageTemplate.create({
        data: {
          tenantId: tenantAId,
          wabaId: waba.id,
          name: `promo_ok_${suffix}`,
          language: 'en_US',
          category: 'MARKETING',
          status: TemplateStatus.APPROVED,
          componentsJson: [{ type: 'BODY', text: 'Hello {{1}}' }],
        },
      }),
      adminDb.client.messageTemplate.create({
        data: {
          tenantId: tenantAId,
          wabaId: waba.id,
          name: `promo_pending_${suffix}`,
          language: 'en_US',
          category: 'MARKETING',
          status: TemplateStatus.PENDING,
          componentsJson: [{ type: 'BODY', text: 'Hi' }],
        },
      }),
      adminDb.client.messageTemplate.create({
        data: {
          tenantId: tenantAId,
          wabaId: waba.id,
          name: `promo_media_${suffix}`,
          language: 'en_US',
          category: 'MARKETING',
          status: TemplateStatus.APPROVED,
          componentsJson: [
            { type: 'HEADER', format: 'IMAGE' },
            { type: 'BODY', text: 'Hi' },
          ],
        },
      }),
    ]);
    approvedTplId = approvedTpl.id;
    unapprovedTplId = unapprovedTpl.id;
    mediaTplId = mediaTpl.id;

    const group = await adminDb.client.contactGroup.create({
      data: { tenantId: tenantAId, name: `Disp Group ${suffix}` },
    });
    groupAId = group.id;

    const contact = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919870000001',
        name: 'Disp Alice',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    await adminDb.client.contactGroupMember.create({
      data: { tenantId: tenantAId, groupId: groupAId, contactId: contact.id },
    });

    const campaignDispatchDispatcher: CampaignDispatchDispatcher = {
      enqueue: dispatchEnqueueMock,
    };
    const outboundMessageDispatcher: OutboundMessageDispatcher = {
      enqueue: outboundEnqueueMock,
    };

    app = createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      ingestDb,
      campaignDispatchDispatcher,
      outboundMessageDispatcher,
    });
  });

  afterAll(async () => {
    await adminDb.client.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
    await adminDb.client.user.deleteMany({ where: { id: { in: createdUserIds } } });
    await Promise.all([
      adminDb.disconnect(),
      appDb.disconnect(),
      authAuditDb.disconnect(),
      platformAdminDb.disconnect(),
      ingestDb.disconnect(),
    ]);
  });

  async function loginAs(email: string): Promise<Record<string, string>> {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password });
    expect(res.status).toBe(200);
    return extractCookies(res.headers['set-cookie']);
  }

  it('validates dispatch preconditions, enqueues campaign-dispatch without creating Messages, and recovers Redis failures', async () => {
    const ownerACookies = await loginAs(ownerAEmail);
    const ownerBCookies = await loginAs(ownerBEmail);
    const msgBefore = await adminDb.client.message.count({ where: { tenantId: tenantAId } });

    // 1. Unmaterialized draft -> 409
    const unmatRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({
        name: 'Unmaterialized Campaign',
        templateId: approvedTplId,
        config: { templateVariables: { '1': 'snapshot.displayName' } },
      });
    expect(unmatRes.status).toBe(201);
    const unmatId = unmatRes.body.data.id as string;

    const dispUnmat = await request(app)
      .post(`/api/v1/campaigns/${unmatId}/dispatch`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({});
    expect(dispUnmat.status).toBe(409);

    // 2. Materialize with missing variable -> 422
    const missingVarRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({
        name: 'Missing Var Campaign',
        templateId: approvedTplId,
        config: { templateVariables: {} },
      });
    expect(missingVarRes.status).toBe(201);
    const missingVarId = missingVarRes.body.data.id as string;

    const missingVarMat = await request(app)
      .post(`/api/v1/campaigns/${missingVarId}/audience/materialize`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [groupAId] });
    expect(missingVarMat.status).toBe(200);

    const dispMissingVar = await request(app)
      .post(`/api/v1/campaigns/${missingVarId}/dispatch`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({});
    expect(dispMissingVar.status).toBe(422);

    // 3. Unapproved & media-header templates rejected (422)
    for (const tplId of [unapprovedTplId, mediaTplId]) {
      const cRes = await request(app)
        .post('/api/v1/campaigns')
        .set('Cookie', toCookieHeader(ownerACookies))
        .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
        .send({ name: `Bad Tpl ${tplId.slice(0, 6)}`, templateId: tplId });
      expect(cRes.status).toBe(201);
      const cId = cRes.body.data.id as string;
      await request(app)
        .post(`/api/v1/campaigns/${cId}/audience/materialize`)
        .set('Cookie', toCookieHeader(ownerACookies))
        .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
        .send({ groupIds: [groupAId] });
      const dRes = await request(app)
        .post(`/api/v1/campaigns/${cId}/dispatch`)
        .set('Cookie', toCookieHeader(ownerACookies))
        .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
        .send({});
      expect(dRes.status).toBe(422);
    }

    // 4. Valid campaign dispatch -> 202 Accepted, QUEUED, dispatchGeneration=1, zero Messages/outbound jobs
    const validRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({
        name: 'Valid Dispatch Campaign',
        templateId: approvedTplId,
        config: { templateVariables: { '1': 'snapshot.displayName' } },
      });
    expect(validRes.status).toBe(201);
    const validId = validRes.body.data.id as string;

    await request(app)
      .post(`/api/v1/campaigns/${validId}/audience/materialize`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [groupAId] });

    // Cross-tenant dispatch rejected (404)
    const crossDisp = await request(app)
      .post(`/api/v1/campaigns/${validId}/dispatch`)
      .set('Cookie', toCookieHeader(ownerBCookies))
      .set('X-CSRF-Token', ownerBCookies['wa_csrf']!)
      .send({});
    expect(crossDisp.status).toBe(404);

    // Simulate Redis failure on first dispatch attempt -> commits QUEUED with dispatchEnqueuedAt=null
    dispatchEnqueueMock.mockRejectedValueOnce(new Error('Redis down'));
    const failEnqueueRes = await request(app)
      .post(`/api/v1/campaigns/${validId}/dispatch`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ batchSize: 50 });
    expect(failEnqueueRes.status).toBe(202);
    expect(failEnqueueRes.body.data.enqueued).toBe(false);
    expect(failEnqueueRes.body.data.campaign.status).toBe('QUEUED');

    // Recovery sweep picks up un-enqueued QUEUED campaign
    const repo = new CampaignsRepository(appDb);
    const recRes = await repo.recoverTenantCampaignDispatches(tenantAId, {
      enqueue: dispatchEnqueueMock,
    });
    expect(recRes.recovered).toBe(1);
    const afterRec = await adminDb.client.campaign.findUniqueOrThrow({ where: { id: validId } });
    expect(afterRec.dispatchEnqueuedAt).not.toBeNull();

    // Idempotent re-dispatch returns alreadyDispatched=true
    const idemRes = await request(app)
      .post(`/api/v1/campaigns/${validId}/dispatch`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({});
    expect(idemRes.status).toBe(202);
    expect(idemRes.body.data.alreadyDispatched).toBe(true);

    // Strict non-sending verification: running Phase 8 Message recovery creates ZERO outbound messages
    await adminDb.client.campaignRecipient.updateMany({
      where: { campaignId: validId },
      data: { status: CampaignRecipientStatus.QUEUED, queuedAt: new Date() },
    });
    const msgRepo = new MessagesRepository(appDb);
    const msgRec = await msgRepo.recoverTenantOutboundDispatches(tenantAId, {
      enqueue: outboundEnqueueMock,
    });
    expect(msgRec.recovered).toBe(0);
    expect(outboundEnqueueMock).not.toHaveBeenCalled();
    expect(await adminDb.client.message.count({ where: { tenantId: tenantAId } })).toBe(msgBefore);
  });

  it('recovers expired RUNNING dispatch leases without touching active unexpired leases', async () => {
    const repo = new CampaignsRepository(appDb);

    const [activeCamp, expiredCamp] = await Promise.all([
      adminDb.client.campaign.create({
        data: {
          tenantId: tenantAId,
          name: `Active Lease ${suffix}`,
          status: CampaignStatus.RUNNING,
          materializationStatus: CampaignMaterializationStatus.COMPLETED,
          dispatchOwnerId: randomUUID(),
          dispatchGeneration: 2,
          dispatchLeaseExpiresAt: new Date(Date.now() + 60_000),
          dispatchEnqueuedAt: new Date(),
        },
      }),
      adminDb.client.campaign.create({
        data: {
          tenantId: tenantAId,
          name: `Expired Lease ${suffix}`,
          status: CampaignStatus.RUNNING,
          materializationStatus: CampaignMaterializationStatus.COMPLETED,
          dispatchOwnerId: randomUUID(),
          dispatchGeneration: 2,
          dispatchLeaseExpiresAt: new Date(Date.now() - 10_000),
          dispatchEnqueuedAt: new Date(),
        },
      }),
    ]);

    const recoveryEnqueue = vi.fn().mockResolvedValue(undefined);
    const res = await repo.recoverTenantCampaignDispatches(tenantAId, {
      enqueue: recoveryEnqueue,
    });
    expect(res.staleReclaimed).toBe(1);
    expect(res.recovered).toBe(1);
    expect(recoveryEnqueue).toHaveBeenCalledTimes(1);
    expect(recoveryEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        campaignId: expiredCamp.id,
        dispatchGeneration: 3,
        trigger: 'recovery',
      }),
    );

    // Active lease untouched
    const activeAfter = await adminDb.client.campaign.findUniqueOrThrow({
      where: { id: activeCamp.id },
    });
    expect(activeAfter.dispatchGeneration).toBe(2);
    expect(activeAfter.dispatchOwnerId).not.toBeNull();
  });

  it('F1: short-circuits redundant enqueues for prepared/enqueued campaigns while preserving un-enqueued recovery', async () => {
    const ownerACookies = await loginAs(ownerAEmail);
    const repo = new CampaignsRepository(appDb);

    // 1. Un-enqueued QUEUED campaign -> re-dispatch enqueues safely without incrementing generation
    const campUnenq = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `F1 Unenqueued ${suffix}`,
        status: CampaignStatus.QUEUED,
        templateId: approvedTplId,
        configJson: { templateVariables: { '1': 'snapshot.displayName' } },
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        dispatchGeneration: 1,
        dispatchEnqueuedAt: null,
        dispatchPreparedAt: null,
      },
    });

    dispatchEnqueueMock.mockClear();
    const resUnenq = await request(app)
      .post(`/api/v1/campaigns/${campUnenq.id}/dispatch`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({});
    expect(resUnenq.status).toBe(202);
    expect(resUnenq.body.data.alreadyDispatched).toBe(true);
    expect(resUnenq.body.data.enqueued).toBe(true);
    expect(dispatchEnqueueMock).toHaveBeenCalledTimes(1);

    const afterUnenq = await adminDb.client.campaign.findUniqueOrThrow({
      where: { id: campUnenq.id },
    });
    expect(afterUnenq.dispatchGeneration).toBe(1);
    expect(afterUnenq.dispatchEnqueuedAt).not.toBeNull();

    // 2. Already-enqueued QUEUED campaign -> short-circuits without calling dispatcher.enqueue
    dispatchEnqueueMock.mockClear();
    const resEnqueued = await request(app)
      .post(`/api/v1/campaigns/${campUnenq.id}/dispatch`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({});
    expect(resEnqueued.status).toBe(202);
    expect(resEnqueued.body.data.alreadyDispatched).toBe(true);
    expect(resEnqueued.body.data.enqueued).toBe(true);
    expect(dispatchEnqueueMock).not.toHaveBeenCalled();

    // 3. Prepared RUNNING campaign -> short-circuits without calling dispatcher.enqueue or incrementing generation
    const campPrepared = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `F1 Prepared ${suffix}`,
        status: CampaignStatus.RUNNING,
        templateId: approvedTplId,
        configJson: { templateVariables: { '1': 'snapshot.displayName' } },
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        dispatchGeneration: 3,
        dispatchEnqueuedAt: new Date(),
        dispatchPreparedAt: new Date(),
      },
    });

    dispatchEnqueueMock.mockClear();
    const resPrepared = await request(app)
      .post(`/api/v1/campaigns/${campPrepared.id}/dispatch`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({});
    expect(resPrepared.status).toBe(202);
    expect(resPrepared.body.data.alreadyDispatched).toBe(true);
    expect(dispatchEnqueueMock).not.toHaveBeenCalled();

    const afterPrepared = await adminDb.client.campaign.findUniqueOrThrow({
      where: { id: campPrepared.id },
    });
    expect(afterPrepared.dispatchGeneration).toBe(3);
    expect(afterPrepared.status).toBe(CampaignStatus.RUNNING);
    expect(repo).toBeDefined();
  });

  it('F2: runs campaign recovery sweep independently when outbound queue is not initialized', async () => {
    const repo = new CampaignsRepository(appDb);
    const camp = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `F2 Independent Sweep ${suffix}`,
        status: CampaignStatus.QUEUED,
        templateId: approvedTplId,
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        dispatchGeneration: 1,
        dispatchEnqueuedAt: null,
      },
    });

    const campEnqueue = vi.fn().mockResolvedValue(undefined);
    await runTenantRecoverySweep({
      platformAdminDb: adminDb,
      logger: createLogger('silent', 'api-test'),
      outbound: null,
      campaigns: { repo, dispatcher: { enqueue: campEnqueue } },
      realtime: null,
    });

    expect(campEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        campaignId: camp.id,
        tenantId: tenantAId,
        dispatchGeneration: 1,
        trigger: 'recovery',
      }),
    );
    const after = await adminDb.client.campaign.findUniqueOrThrow({ where: { id: camp.id } });
    expect(after.dispatchEnqueuedAt).not.toBeNull();
  });

  it('F3-A & F3-B: serializes concurrent POST /dispatch requests and enforces 422 dynamic URL / 409 CANCELLED & COMPLETED', async () => {
    const ownerACookies = await loginAs(ownerAEmail);

    // Concurrent dispatch on one eligible materialized campaign
    const campRes = await request(app)
      .post('/api/v1/campaigns')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({
        name: `Concurrent Disp ${suffix}`,
        templateId: approvedTplId,
        config: { templateVariables: { '1': 'snapshot.displayName' } },
      });
    expect(campRes.status).toBe(201);
    const campId = campRes.body.data.id as string;

    const matRes = await request(app)
      .post(`/api/v1/campaigns/${campId}/audience/materialize`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ groupIds: [groupAId] });
    expect(matRes.status).toBe(200);

    dispatchEnqueueMock.mockClear();
    const [d1, d2] = await Promise.all([
      request(app)
        .post(`/api/v1/campaigns/${campId}/dispatch`)
        .set('Cookie', toCookieHeader(ownerACookies))
        .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
        .send({}),
      request(app)
        .post(`/api/v1/campaigns/${campId}/dispatch`)
        .set('Cookie', toCookieHeader(ownerACookies))
        .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
        .send({}),
    ]);

    expect(d1.status).toBe(202);
    expect(d2.status).toBe(202);
    const alreadyFlags = [d1.body.data.alreadyDispatched, d2.body.data.alreadyDispatched].sort();
    expect(alreadyFlags).toEqual([false, true]);

    const afterConc = await adminDb.client.campaign.findUniqueOrThrow({ where: { id: campId } });
    expect(afterConc.dispatchGeneration).toBe(1);
    expect(afterConc.status).toBe(CampaignStatus.QUEUED);
    for (const call of dispatchEnqueueMock.mock.calls) {
      expect(call[0].dispatchGeneration).toBe(1);
    }

    // Dynamic URL button template -> 422
    const waba = await adminDb.client.whatsappBusinessAccount.findFirstOrThrow({
      where: { tenantId: tenantAId },
    });
    const dynBtnTpl = await adminDb.client.messageTemplate.create({
      data: {
        tenantId: tenantAId,
        wabaId: waba.id,
        name: `promo_dyn_btn_${suffix}`,
        language: 'en_US',
        category: 'MARKETING',
        status: TemplateStatus.APPROVED,
        componentsJson: [
          { type: 'BODY', text: 'Check this out' },
          { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Open', url: 'https://x.co/{{1}}' }] },
        ],
      },
    });
    const dynCamp = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `DynBtn ${suffix}`,
        status: CampaignStatus.DRAFT,
        templateId: dynBtnTpl.id,
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
      },
    });
    const dynDisp = await request(app)
      .post(`/api/v1/campaigns/${dynCamp.id}/dispatch`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({});
    expect(dynDisp.status).toBe(422);
    const dynAfter = await adminDb.client.campaign.findUniqueOrThrow({ where: { id: dynCamp.id } });
    expect(dynAfter.status).toBe(CampaignStatus.DRAFT);

    // CANCELLED and COMPLETED campaigns -> 409
    for (const badStatus of [CampaignStatus.CANCELLED, CampaignStatus.COMPLETED]) {
      const badCamp = await adminDb.client.campaign.create({
        data: {
          tenantId: tenantAId,
          name: `Status ${badStatus} ${suffix}`,
          status: badStatus,
          templateId: approvedTplId,
          materializationStatus: CampaignMaterializationStatus.COMPLETED,
        },
      });
      const badDisp = await request(app)
        .post(`/api/v1/campaigns/${badCamp.id}/dispatch`)
        .set('Cookie', toCookieHeader(ownerACookies))
        .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
        .send({});
      expect(badDisp.status).toBe(409);
      const badAfter = await adminDb.client.campaign.findUniqueOrThrow({
        where: { id: badCamp.id },
      });
      expect(badAfter.status).toBe(badStatus);
    }
  });
});
