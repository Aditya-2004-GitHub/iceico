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
  ConversationStatus,
  createDatabaseService,
  type DatabaseService,
  MessageDirection,
  MessageStatus,
  MessageType,
  MembershipStatus,
  PhoneNumberStatus,
  UserStatus,
  WabaStatus,
} from '@whatsapp-saas/database';
import { createApp } from '../app.js';
import { parseApiEnv } from '../config/env.js';
import { createLogger } from '../common/logger/logger.js';
import { hashPassword } from '../modules/auth/auth.crypto.js';
import { MessagesRepository } from '../modules/messages/messages.repository.js';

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

describe('Phase 10.4.3: Campaign Cancellation & Outbound Recovery Integration', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let authAuditDb: DatabaseService;
  let platformAdminDb: DatabaseService;
  let ingestDb: DatabaseService;
  let app: ReturnType<typeof createApp>;

  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];
  let tenantAId = '';
  let ownerAEmail = '';
  const password = 'Password123!';

  async function loginAs(email: string) {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password });
    expect(res.status).toBe(200);
    return extractCookies(res.headers['set-cookie']);
  }

  beforeAll(async () => {
    const env = parseApiEnv({
      ...process.env,
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
    });
    const logger = createLogger('silent', 'api-test');

    adminDb = createDatabaseService({ databaseUrl: adminUrl, logger });
    appDb = createDatabaseService({ databaseUrl: appUrl, logger });
    authAuditDb = createDatabaseService({ databaseUrl: authAuditUrl, logger });
    platformAdminDb = createDatabaseService({ databaseUrl: platformAdminUrl, logger });
    ingestDb = createDatabaseService({ databaseUrl: ingestUrl, logger });
    await Promise.all([
      adminDb.connect(),
      appDb.connect(),
      authAuditDb.connect(),
      platformAdminDb.connect(),
      ingestDb.connect(),
    ]);

    const plan = await adminDb.client.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    const roleOwner = await adminDb.client.role.findFirstOrThrow({
      where: { tenantId: null, name: 'Tenant Owner' },
    });
    const tenantA = await adminDb.client.tenant.create({
      data: { name: `CampCancel A ${suffix}`, slug: `campcancel-a-${suffix}`, planId: plan.id },
    });
    tenantAId = tenantA.id;
    createdTenantIds.push(tenantAId);

    ownerAEmail = `owner-1043-${suffix}@example.com`;
    const userA = await adminDb.client.user.create({
      data: {
        email: ownerAEmail,
        passwordHash: await hashPassword(password),
        name: 'Owner 1043',
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
      },
    });
    createdUserIds.push(userA.id);
    await adminDb.client.tenantMembership.create({
      data: {
        tenantId: tenantAId,
        userId: userA.id,
        roleId: roleOwner.id,
        status: MembershipStatus.ACTIVE,
      },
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

  it('allows cancelling RUNNING campaigns via PATCH and reconciles stale PROCESSING campaign messages via recovery', async () => {
    const cookies = await loginAs(ownerAEmail);

    const contact = await adminDb.client.contact.create({
      data: {
        tenantId: tenantAId,
        phoneE164: '+919882000001',
        name: 'Recovery Contact',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    const waba = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenantAId,
        metaWabaId: `waba-1043-${suffix}`,
        displayName: 'WABA 1043',
        status: WabaStatus.CONNECTED,
      },
    });
    const phone = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenantAId,
        wabaId: waba.id,
        metaPhoneNumberId: `pn-1043-${suffix}`,
        displayPhoneNumber: '+15550009999',
        status: PhoneNumberStatus.CONNECTED,
      },
    });
    const conv = await adminDb.client.conversation.create({
      data: {
        tenantId: tenantAId,
        contactId: contact.id,
        phoneNumberId: phone.id,
        status: ConversationStatus.OPEN,
      },
    });

    // 1. Cancel RUNNING campaign -> cancels unsent QUEUED recipients
    const runningCamp = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `Running Cancel ${suffix}`,
        status: CampaignStatus.RUNNING,
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        dispatchPreparedAt: new Date(),
      },
    });
    await adminDb.client.campaignRecipient.create({
      data: {
        tenantId: tenantAId,
        campaignId: runningCamp.id,
        contactId: contact.id,
        status: CampaignRecipientStatus.QUEUED,
        messageId: null,
        snapshotVersion: 1,
        snapshotJson: { version: 1 },
      },
    });

    const cancelRes = await request(app)
      .patch(`/api/v1/campaigns/${runningCamp.id}`)
      .set('Cookie', toCookieHeader(cookies))
      .set('X-CSRF-Token', cookies['wa_csrf']!)
      .send({ status: 'CANCELLED' });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.status).toBe('CANCELLED');

    const cancelledRec = await adminDb.client.campaignRecipient.findFirstOrThrow({
      where: { campaignId: runningCamp.id },
    });
    expect(cancelledRec.status).toBe(CampaignRecipientStatus.CANCELLED);

    // 2. Stale PROCESSING campaign message without wamid -> recovery marks UNKNOWN (never resends) and completes campaign
    const recCamp = await adminDb.client.campaign.create({
      data: {
        tenantId: tenantAId,
        name: `Stale Proc ${suffix}`,
        status: CampaignStatus.RUNNING,
        materializationStatus: CampaignMaterializationStatus.COMPLETED,
        dispatchPreparedAt: new Date(),
      },
    });
    const staleMsg = await adminDb.client.message.create({
      data: {
        tenantId: tenantAId,
        conversationId: conv.id,
        wabaId: waba.id,
        phoneNumberId: phone.id,
        contactId: contact.id,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.TEMPLATE,
        status: MessageStatus.PROCESSING,
        purpose: 'whatsapp_marketing',
        processingStartedAt: new Date(Date.now() - 10 * 60_000),
      },
    });
    await adminDb.client.campaignRecipient.create({
      data: {
        tenantId: tenantAId,
        campaignId: recCamp.id,
        contactId: contact.id,
        status: CampaignRecipientStatus.PROCESSING,
        messageId: staleMsg.id,
        snapshotVersion: 1,
        snapshotJson: { version: 1 },
      },
    });

    const msgRepo = new MessagesRepository(appDb);
    const outEnq = vi.fn().mockResolvedValue(undefined);
    const recRes = await msgRepo.recoverTenantOutboundDispatches(tenantAId, { enqueue: outEnq });
    expect(recRes.staleReclaimed).toBe(1);
    expect(outEnq).not.toHaveBeenCalled();

    const recCampAfter = await adminDb.client.campaign.findUniqueOrThrow({
      where: { id: recCamp.id },
    });
    expect(recCampAfter.status).toBe(CampaignStatus.COMPLETED);
    const recAfter = await adminDb.client.campaignRecipient.findFirstOrThrow({
      where: { campaignId: recCamp.id },
    });
    expect(recAfter.status).toBe(CampaignRecipientStatus.UNKNOWN);

    // 3. Crash after Message creation (QUEUED, dispatchedAt=null) recovers via Phase 8 recovery, while UNKNOWN is NEVER resent
    const unDispatchedMsg = await adminDb.client.message.create({
      data: {
        tenantId: tenantAId,
        conversationId: conv.id,
        wabaId: waba.id,
        phoneNumberId: phone.id,
        contactId: contact.id,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.TEMPLATE,
        status: MessageStatus.QUEUED,
        purpose: 'whatsapp_marketing',
        dispatchedAt: null,
      },
    });
    const enq2 = vi.fn().mockResolvedValue(undefined);
    const rec2 = await msgRepo.recoverTenantOutboundDispatches(tenantAId, { enqueue: enq2 });
    expect(rec2.recovered).toBe(1);
    expect(enq2).toHaveBeenCalledTimes(1);
    expect(enq2).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: unDispatchedMsg.id }),
      expect.objectContaining({ jobId: `out-msg-${unDispatchedMsg.id}` }),
    );
    const afterUnDispatched = await adminDb.client.message.findUniqueOrThrow({
      where: { id: unDispatchedMsg.id },
    });
    expect(afterUnDispatched.dispatchedAt).not.toBeNull();
  });
});
