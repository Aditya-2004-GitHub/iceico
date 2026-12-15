import { createServer, type Server as HttpServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import dotenv from 'dotenv';
import request from 'supertest';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ConsentStatus,
  ConversationStatus,
  createDatabaseService,
  type DatabaseService,
  MediaOrigin,
  MediaProcessingStatus,
  MediaScanStatus,
  MediaType,
  MembershipStatus,
  MessageDirection,
  MessageStatus,
  MessageType,
  PhoneNumberStatus,
  UserStatus,
  WabaStatus,
} from '@whatsapp-saas/database';
import type { MediaStorageService } from '@whatsapp-saas/shared-utils';
import { parseApiEnv } from '../config/env.js';
import { createLogger } from '../common/logger/logger.js';
import { createApp } from '../app.js';
import { hashPassword } from '../modules/auth/auth.crypto.js';
import { createRealtimeGateway, type RealtimeGateway } from '../realtime/socket.server.js';
import type {
  MailAdapter,
  TeamInvitationEmailMessage,
} from '../infrastructure/mail/mail.adapter.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL']!;
const appUrl = process.env['APP_DATABASE_URL']!;
const authAuditUrl = process.env['AUTH_DATABASE_URL'] ?? appUrl;
const platformAdminUrl = process.env['PLATFORM_ADMIN_DATABASE_URL'] ?? appUrl;
const ingestUrl = process.env['INGEST_DATABASE_URL'] ?? appUrl;

function extractCookies(setCookieHeader: string[] | string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const cookie of list) {
    const first = cookie.split(';')[0] ?? '';
    const eqIdx = first.indexOf('=');
    if (eqIdx > 0) {
      result[first.slice(0, eqIdx).trim()] = first.slice(eqIdx + 1).trim();
    }
  }
  return result;
}

function toCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

describe('Tenant Team Management, Invitations & Conversation-Level RBAC Integration', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let authAuditDb: DatabaseService;
  let platformAdminDb: DatabaseService;
  let ingestDb: DatabaseService;
  let app: ReturnType<typeof createApp>;
  let httpServer: HttpServer;
  let gateway: RealtimeGateway;
  let baseUrl = '';

  const sentInvites: TeamInvitationEmailMessage[] = [];
  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];
  const suffix = randomUUID().slice(0, 8);
  const password = 'TeamStrongPassword123!';

  let tenantAId = '';
  let tenantBId = '';
  let ownerAEmail = '';
  let ownerBEmail = '';
  let agentRoleId = '';
  let managerRoleId = '';
  let ownerRoleId = '';
  let conv1Id = '';
  let conv2Id = '';
  let convUnassignedId = '';
  let contact1Id = '';
  let contact2Id = '';
  let media1Id = '';
  let media2Id = '';
  let agent1UserId = '';
  let agent2UserId = '';

  beforeAll(async () => {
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

    const env = parseApiEnv({
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL: adminUrl,
      APP_DATABASE_URL: appUrl,
      AUTH_DATABASE_URL: authAuditUrl,
      PLATFORM_ADMIN_DATABASE_URL: platformAdminUrl,
      INGEST_DATABASE_URL: ingestUrl,
      JWT_ACCESS_SECRET: 'test_access_secret_32_characters_long',
      JWT_REFRESH_SECRET: 'test_refresh_secret_32_characters_long',
    });

    const logger = createLogger('silent');
    const mailAdapter: MailAdapter = {
      sendVerificationEmail: async () => {},
      sendPasswordResetEmail: async () => {},
      sendTeamInvitationEmail: async (msg) => {
        sentInvites.push(msg);
      },
    };

    const objects = new Map<string, { body: Buffer; contentType: string }>();
    const storage: MediaStorageService = {
      putObject: async (input) => {
        const chunks: Buffer[] = [];
        for await (const c of input.body) {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        }
        const buf = Buffer.concat(chunks);
        objects.set(input.key, { body: buf, contentType: input.contentType });
        return { key: input.key, sizeBytes: buf.length };
      },
      getObjectStream: async (key) => {
        const item = objects.get(key);
        if (!item) throw new Error('Not found');
        return {
          stream: Readable.from(item.body),
          contentLength: item.body.length,
          contentType: item.contentType,
          totalSize: item.body.length,
        };
      },
      deleteObject: async (key) => {
        objects.delete(key);
      },
      headObject: async (key) => {
        const item = objects.get(key);
        return item
          ? { exists: true, contentLength: item.body.length, contentType: item.contentType }
          : { exists: false };
      },
    };
    await storage.putObject({
      key: `test/${suffix}/a1.jpg`,
      body: Readable.from(Buffer.from([0xff, 0xd8, 0xff, 0xe0])),
      contentType: 'image/jpeg',
    });
    await storage.putObject({
      key: `test/${suffix}/a2.jpg`,
      body: Readable.from(Buffer.from([0xff, 0xd8, 0xff, 0xe0])),
      contentType: 'image/jpeg',
    });

    httpServer = createServer();
    gateway = await createRealtimeGateway({
      httpServer,
      env,
      prisma: adminDb.client,
      db: appDb,
      logger,
    });

    app = createApp({
      env,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      ingestDb,
      logger,
      mailAdapter,
      mediaStorage: storage,
      realtimePublisher: gateway.publisher,
      outboundMessageDispatcher: { enqueue: async () => {} },
    });

    httpServer.on('request', app);
    await new Promise<void>((resolveListen) => {
      httpServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = httpServer.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind test HTTP server');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const [plan, ownerRole, managerRole, agentRole] = await Promise.all([
      adminDb.client.plan.findUniqueOrThrow({ where: { code: 'starter' } }),
      adminDb.client.role.findFirstOrThrow({ where: { name: 'Tenant Owner', tenantId: null } }),
      adminDb.client.role.findFirstOrThrow({ where: { name: 'Manager', tenantId: null } }),
      adminDb.client.role.findFirstOrThrow({ where: { name: 'Agent', tenantId: null } }),
    ]);
    ownerRoleId = ownerRole.id;
    managerRoleId = managerRole.id;
    agentRoleId = agentRole.id;

    const [tA, tB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `Team A ${suffix}`, slug: `team-a-${suffix}`, planId: plan.id },
      }),
      adminDb.client.tenant.create({
        data: { name: `Team B ${suffix}`, slug: `team-b-${suffix}`, planId: plan.id },
      }),
    ]);
    tenantAId = tA.id;
    tenantBId = tB.id;
    createdTenantIds.push(tenantAId, tenantBId);

    ownerAEmail = `owner-a-${suffix}@test.local`;
    ownerBEmail = `owner-b-${suffix}@test.local`;
    const pwHash = await hashPassword(password);
    const [uOwnerA, uOwnerB, uAgent2, uManager] = await Promise.all([
      adminDb.client.user.create({
        data: {
          email: ownerAEmail,
          name: 'Owner A',
          passwordHash: pwHash,
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
      adminDb.client.user.create({
        data: {
          email: ownerBEmail,
          name: 'Owner B',
          passwordHash: pwHash,
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
      adminDb.client.user.create({
        data: {
          email: `agent2-${suffix}@test.local`,
          name: 'Agent Two',
          passwordHash: pwHash,
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
      adminDb.client.user.create({
        data: {
          email: `manager-${suffix}@test.local`,
          name: 'Team Manager',
          passwordHash: pwHash,
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      }),
    ]);
    agent2UserId = uAgent2.id;
    createdUserIds.push(uOwnerA.id, uOwnerB.id, uAgent2.id, uManager.id);

    await adminDb.client.tenantMembership.createMany({
      data: [
        {
          tenantId: tenantAId,
          userId: uOwnerA.id,
          roleId: ownerRoleId,
          status: MembershipStatus.ACTIVE,
        },
        {
          tenantId: tenantBId,
          userId: uOwnerB.id,
          roleId: ownerRoleId,
          status: MembershipStatus.ACTIVE,
        },
        {
          tenantId: tenantAId,
          userId: uAgent2.id,
          roleId: agentRoleId,
          status: MembershipStatus.ACTIVE,
        },
        {
          tenantId: tenantAId,
          userId: uManager.id,
          roleId: managerRoleId,
          status: MembershipStatus.ACTIVE,
        },
      ],
    });

    const wabaA = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenantAId,
        metaWabaId: `waba-tr-${suffix}`,
        displayName: 'WABA Team Test',
        status: WabaStatus.CONNECTED,
      },
    });
    const phoneA = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenantAId,
        wabaId: wabaA.id,
        metaPhoneNumberId: `pn-tr-${suffix}`,
        displayPhoneNumber: '+15550009999',
        status: PhoneNumberStatus.CONNECTED,
      },
    });

    const [c1, c2, c3] = await Promise.all([
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: `+91980001${suffix.slice(0, 4).replace(/[^0-9]/g, '1')}1`,
          name: 'Customer One',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: `+91980002${suffix.slice(0, 4).replace(/[^0-9]/g, '2')}2`,
          name: 'Customer Two',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: `+91980003${suffix.slice(0, 4).replace(/[^0-9]/g, '3')}3`,
          name: 'Customer Three',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
    ]);
    contact1Id = c1.id;
    contact2Id = c2.id;

    const [cv1, cv2, cv3] = await Promise.all([
      adminDb.client.conversation.create({
        data: {
          tenantId: tenantAId,
          phoneNumberId: phoneA.id,
          contactId: c1.id,
          status: ConversationStatus.OPEN,
          lastMessageAt: new Date(),
          lastMessagePreview: 'Hello 1',
        },
      }),
      adminDb.client.conversation.create({
        data: {
          tenantId: tenantAId,
          phoneNumberId: phoneA.id,
          contactId: c2.id,
          status: ConversationStatus.OPEN,
          assignedUserId: agent2UserId,
          lastMessageAt: new Date(),
          lastMessagePreview: 'Hello 2',
        },
      }),
      adminDb.client.conversation.create({
        data: {
          tenantId: tenantAId,
          phoneNumberId: phoneA.id,
          contactId: c3.id,
          status: ConversationStatus.OPEN,
          lastMessageAt: new Date(),
          lastMessagePreview: 'Unassigned',
        },
      }),
    ]);
    conv1Id = cv1.id;
    conv2Id = cv2.id;
    convUnassignedId = cv3.id;

    const [m1, m2] = await Promise.all([
      adminDb.client.mediaAsset.create({
        data: {
          tenantId: tenantAId,
          uploadedByUserId: uOwnerA.id,
          mediaType: MediaType.IMAGE,
          origin: MediaOrigin.META_INBOUND,
          mimeType: 'image/jpeg',
          originalFilename: 'a1.jpg',
          storageKey: `test/${suffix}/a1.jpg`,
          fileSize: 4,
          checksumSha256: 'a'.repeat(64),
          processingStatus: MediaProcessingStatus.READY,
          scanStatus: MediaScanStatus.CLEAN,
        },
      }),
      adminDb.client.mediaAsset.create({
        data: {
          tenantId: tenantAId,
          uploadedByUserId: uOwnerA.id,
          mediaType: MediaType.IMAGE,
          origin: MediaOrigin.META_INBOUND,
          mimeType: 'image/jpeg',
          originalFilename: 'a2.jpg',
          storageKey: `test/${suffix}/a2.jpg`,
          fileSize: 4,
          checksumSha256: 'b'.repeat(64),
          processingStatus: MediaProcessingStatus.READY,
          scanStatus: MediaScanStatus.CLEAN,
        },
      }),
    ]);
    media1Id = m1.id;
    media2Id = m2.id;

    await Promise.all([
      adminDb.client.message.create({
        data: {
          tenantId: tenantAId,
          conversationId: conv1Id,
          wabaId: wabaA.id,
          phoneNumberId: phoneA.id,
          contactId: c1.id,
          direction: MessageDirection.INBOUND,
          type: MessageType.IMAGE,
          status: MessageStatus.DELIVERED,
          mediaAssetId: media1Id,
          payloadJson: {},
        },
      }),
      adminDb.client.message.create({
        data: {
          tenantId: tenantAId,
          conversationId: conv2Id,
          wabaId: wabaA.id,
          phoneNumberId: phoneA.id,
          contactId: c2.id,
          direction: MessageDirection.INBOUND,
          type: MessageType.IMAGE,
          status: MessageStatus.DELIVERED,
          mediaAssetId: media2Id,
          payloadJson: {},
        },
      }),
    ]);
  });

  afterAll(async () => {
    await gateway.close();
    httpServer.close();
    for (const tid of createdTenantIds) {
      await adminDb.client.tenant.delete({ where: { id: tid } }).catch(() => {});
    }
    for (const uid of createdUserIds) {
      await adminDb.client.user.delete({ where: { id: uid } }).catch(() => {});
    }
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

  it('covers invitations, role presets, conversation-level RBAC, Socket.IO, media auth, deactivation, and last-owner protection', async () => {
    const ownerACookies = await loginAs(ownerAEmail);
    const ownerBCookies = await loginAs(ownerBEmail);
    const managerCookies = await loginAs(`manager-${suffix}@test.local`);

    // 1. Owner invites new employee (Agent) - token must never be returned in HTTP response
    const empEmail = `agent1-${suffix}@test.local`;
    const inviteRes = await request(app)
      .post('/api/v1/team/invitations')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ email: empEmail, name: 'Agent One', roleId: agentRoleId });
    expect(inviteRes.status).toBe(201);
    expect(inviteRes.body.data.invitation.status).toBe('PENDING');
    expect(JSON.stringify(inviteRes.body)).not.toContain('token');

    const sent = sentInvites.find((i) => i.to === empEmail);
    expect(sent?.token).toBeTruthy();

    // 2. New employee inspects & accepts invitation
    const csrfRes = await request(app).get('/api/v1/auth/csrf');
    const anonCookies = extractCookies(csrfRes.headers['set-cookie']);

    const inspectRes = await request(app)
      .get('/api/v1/team/invitations/inspect')
      .query({ token: sent!.token });
    expect(inspectRes.status).toBe(200);
    expect(inspectRes.body.data.invitation.requiresAccountCreation).toBe(true);

    const acceptRes = await request(app)
      .post('/api/v1/team/invitations/accept')
      .set('Cookie', toCookieHeader(anonCookies))
      .set('X-CSRF-Token', anonCookies['wa_csrf']!)
      .send({ token: sent!.token, name: 'Agent One', password });
    expect(acceptRes.status).toBe(200);
    agent1UserId = acceptRes.body.data.accepted.userId;
    createdUserIds.push(agent1UserId);

    // 6. Duplicate invitation acceptance prevention
    const dupAccept = await request(app)
      .post('/api/v1/team/invitations/accept')
      .set('Cookie', toCookieHeader(anonCookies))
      .set('X-CSRF-Token', anonCookies['wa_csrf']!)
      .send({ token: sent!.token, name: 'Agent One', password });
    expect(dupAccept.status).toBe(409);

    // 3. Existing user (Agent One) invited to Tenant B joins without duplicate user account
    const inviteBRes = await request(app)
      .post('/api/v1/team/invitations')
      .set('Cookie', toCookieHeader(ownerBCookies))
      .set('X-CSRF-Token', ownerBCookies['wa_csrf']!)
      .send({ email: empEmail, roleId: agentRoleId });
    expect(inviteBRes.status).toBe(201);
    const sentB = sentInvites.filter((i) => i.to === empEmail).pop()!;

    const acceptBRes = await request(app)
      .post('/api/v1/team/invitations/accept')
      .set('Cookie', toCookieHeader(anonCookies))
      .set('X-CSRF-Token', anonCookies['wa_csrf']!)
      .send({ token: sentB.token, password });
    expect(acceptBRes.status).toBe(200);
    expect(acceptBRes.body.data.accepted.userId).toBe(agent1UserId);

    // 4 & 5. Expired & revoked invitations rejected
    const expInviteRes = await request(app)
      .post('/api/v1/team/invitations')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ email: `expired-${suffix}@test.local`, roleId: agentRoleId });
    expect(expInviteRes.status).toBe(201);
    const expToken = sentInvites.find((i) => i.to === `expired-${suffix}@test.local`)!.token;
    await adminDb.client.tenantInvitation.update({
      where: { id: expInviteRes.body.data.invitation.id },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const expAccept = await request(app)
      .post('/api/v1/team/invitations/accept')
      .set('Cookie', toCookieHeader(anonCookies))
      .set('X-CSRF-Token', anonCookies['wa_csrf']!)
      .send({ token: expToken, name: 'Exp User', password });
    expect(expAccept.status).toBe(410);

    const revInviteRes = await request(app)
      .post('/api/v1/team/invitations')
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ email: `revoked-${suffix}@test.local`, roleId: agentRoleId });
    expect(revInviteRes.status).toBe(201);
    const revToken = sentInvites.find((i) => i.to === `revoked-${suffix}@test.local`)!.token;
    const revokeRes = await request(app)
      .post(`/api/v1/team/invitations/${revInviteRes.body.data.invitation.id}/revoke`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!);
    expect(revokeRes.status).toBe(200);
    const revAccept = await request(app)
      .post('/api/v1/team/invitations/accept')
      .set('Cookie', toCookieHeader(anonCookies))
      .set('X-CSRF-Token', anonCookies['wa_csrf']!)
      .send({ token: revToken, name: 'Rev User', password });
    expect(revAccept.status).toBe(410);

    // Agent One logs in & switches to Tenant A
    const agentInitCookies = await loginAs(empEmail);
    const switchARes = await request(app)
      .post('/api/v1/tenants/switch')
      .set('Cookie', toCookieHeader(agentInitCookies))
      .set('X-CSRF-Token', agentInitCookies['wa_csrf']!)
      .send({ tenantId: tenantAId });
    expect(switchARes.status).toBe(200);
    const agentCookies = {
      ...agentInitCookies,
      ...extractCookies(switchARes.headers['set-cookie']),
    };

    // 11. Manager views all team conversations & assigns conv1 to Agent One
    const mgrList = await request(app)
      .get('/api/v1/conversations')
      .set('Cookie', toCookieHeader(managerCookies));
    expect(mgrList.status).toBe(200);
    expect(mgrList.body.data.items.length).toBeGreaterThanOrEqual(3);

    const assignRes = await request(app)
      .patch(`/api/v1/conversations/${conv1Id}/assignment`)
      .set('Cookie', toCookieHeader(managerCookies))
      .set('X-CSRF-Token', managerCookies['wa_csrf']!)
      .send({ assignedUserId: agent1UserId });
    expect(assignRes.status).toBe(200);

    // Manager denied Meta WhatsApp settings (403)
    const mgrMeta = await request(app)
      .get('/api/v1/meta/assets')
      .set('Cookie', toCookieHeader(managerCookies));
    expect(mgrMeta.status).toBe(403);

    // 7 & 8. Agent views assigned conversation (conv1), denied other agent's (conv2) and unassigned (conv3)
    const agentList = await request(app)
      .get('/api/v1/conversations')
      .set('Cookie', toCookieHeader(agentCookies));
    expect(agentList.status).toBe(200);
    expect(agentList.body.data.items.map((c: { id: string }) => c.id)).toEqual([conv1Id]);

    expect(
      (
        await request(app)
          .get(`/api/v1/conversations/${conv1Id}`)
          .set('Cookie', toCookieHeader(agentCookies))
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .get(`/api/v1/conversations/${conv2Id}`)
          .set('Cookie', toCookieHeader(agentCookies))
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/v1/conversations/${convUnassignedId}`)
          .set('Cookie', toCookieHeader(agentCookies))
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/v1/conversations/${conv2Id}/messages`)
          .set('Cookie', toCookieHeader(agentCookies))
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/v1/messages/text')
          .set('Cookie', toCookieHeader(agentCookies))
          .set('X-CSRF-Token', agentCookies['wa_csrf']!)
          .send({ contactId: contact2Id, body: 'Unauthorized reply' })
      ).status,
    ).toBe(403);

    // Allowed outbound reply in assigned conversation
    expect(
      (
        await request(app)
          .post('/api/v1/messages/text')
          .set('Cookie', toCookieHeader(agentCookies))
          .set('X-CSRF-Token', agentCookies['wa_csrf']!)
          .send({ contactId: contact1Id, body: 'Authorized agent reply' })
      ).status,
    ).toBe(202);

    // 9, 10, 12. Agent denied campaigns, templates, WhatsApp settings, team management, contacts browse, and assignment
    expect(
      (await request(app).get('/api/v1/campaigns').set('Cookie', toCookieHeader(agentCookies)))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/templates').set('Cookie', toCookieHeader(agentCookies)))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/meta/assets').set('Cookie', toCookieHeader(agentCookies)))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/team/members').set('Cookie', toCookieHeader(agentCookies)))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get('/api/v1/contacts').set('Cookie', toCookieHeader(agentCookies)))
        .status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch(`/api/v1/conversations/${conv1Id}/assignment`)
          .set('Cookie', toCookieHeader(agentCookies))
          .set('X-CSRF-Token', agentCookies['wa_csrf']!)
          .send({ assignedUserId: null })
      ).status,
    ).toBe(403);

    // 14. Media download authorization
    expect(
      (
        await request(app)
          .get(`/api/v1/media/${media1Id}/content`)
          .set('Cookie', toCookieHeader(agentCookies))
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .get(`/api/v1/media/${media2Id}/content`)
          .set('Cookie', toCookieHeader(agentCookies))
      ).status,
    ).toBe(403);

    // 13. Socket.IO conversation-level authorization
    const agentSocket: ClientSocket = ioClient(baseUrl, {
      path: '/socket.io',
      extraHeaders: { Cookie: toCookieHeader(agentCookies) },
      transports: ['websocket'],
    });
    await new Promise<void>((resolveConn, rejectConn) => {
      agentSocket.on('connect', () => resolveConn());
      agentSocket.on('connect_error', (err) => rejectConn(err));
    });

    const subAllowed = await new Promise<{ ok: boolean; error?: string }>((resAck) => {
      agentSocket.emit('conversation:subscribe', { conversationId: conv1Id }, resAck);
    });
    expect(subAllowed.ok).toBe(true);

    const subForbidden = await new Promise<{ ok: boolean; error?: string }>((resAck) => {
      agentSocket.emit('conversation:subscribe', { conversationId: conv2Id }, resAck);
    });
    expect(subForbidden.ok).toBe(false);
    expect(subForbidden.error).toBe('Forbidden');

    const receivedStatusEvents: Array<{ conversationId?: string; status?: string }> = [];
    agentSocket.on(
      'message.status.updated',
      (envPayload: { payload?: Record<string, unknown> }) => {
        receivedStatusEvents.push({
          conversationId: envPayload?.payload?.['conversationId'] as string | undefined,
          status: envPayload?.payload?.['status'] as string | undefined,
        });
      },
    );

    await gateway.publisher.publishOutboxEvents(tenantAId, [
      {
        id: randomUUID(),
        tenantId: tenantAId,
        eventType: 'message.status.updated',
        aggregateId: randomUUID(),
        payloadJson: { conversationId: conv1Id, messageId: randomUUID(), status: 'SENT' },
        createdAt: new Date(),
      },
      {
        id: randomUUID(),
        tenantId: tenantAId,
        eventType: 'message.status.updated',
        aggregateId: randomUUID(),
        payloadJson: { conversationId: conv2Id, messageId: randomUUID(), status: 'SENT' },
        createdAt: new Date(),
      },
    ]);

    await new Promise((r) => setTimeout(r, 100));
    expect(receivedStatusEvents).toEqual([{ conversationId: conv1Id, status: 'SENT' }]);
    agentSocket.disconnect();

    // 16. Cross-tenant isolation on team members
    const membersARes = await request(app)
      .get('/api/v1/team/members')
      .set('Cookie', toCookieHeader(ownerACookies));
    expect(membersARes.status).toBe(200);
    const ownerAMembership = membersARes.body.data.members.find(
      (m: { email: string }) => m.email === ownerAEmail,
    );
    const agent1Membership = membersARes.body.data.members.find(
      (m: { userId: string }) => m.userId === agent1UserId,
    );

    const crossTenantDeactivate = await request(app)
      .post(`/api/v1/team/members/${agent1Membership.membershipId}/deactivate`)
      .set('Cookie', toCookieHeader(ownerBCookies))
      .set('X-CSRF-Token', ownerBCookies['wa_csrf']!);
    expect(crossTenantDeactivate.status).toBe(404);

    // 17. Last Tenant Owner protection
    const lastOwnerRoleChange = await request(app)
      .patch(`/api/v1/team/members/${ownerAMembership.membershipId}/role`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!)
      .send({ roleId: managerRoleId });
    expect(lastOwnerRoleChange.status).toBe(403); // self-role change blocked

    // 15. Membership deactivation, conversation unassignment, and session revocation
    const deactivateRes = await request(app)
      .post(`/api/v1/team/members/${agent1Membership.membershipId}/deactivate`)
      .set('Cookie', toCookieHeader(ownerACookies))
      .set('X-CSRF-Token', ownerACookies['wa_csrf']!);
    expect(deactivateRes.status).toBe(200);
    expect(deactivateRes.body.data.member.membershipStatus).toBe('SUSPENDED');

    // Immediate loss of access using deactivated agent's existing cookies
    const afterDeactivateRes = await request(app)
      .get(`/api/v1/conversations/${conv1Id}`)
      .set('Cookie', toCookieHeader(agentCookies));
    expect([401, 403]).toContain(afterDeactivateRes.status);

    // Conversation was unassigned, not deleted
    const convAfter = await adminDb.client.conversation.findUniqueOrThrow({
      where: { id: conv1Id },
    });
    expect(convAfter.assignedUserId).toBeNull();
  });
});
