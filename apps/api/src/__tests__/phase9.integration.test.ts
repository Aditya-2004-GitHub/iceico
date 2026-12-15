import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import request from 'supertest';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ConsentStatus,
  ConversationStatus,
  createDatabaseService,
  type DatabaseService,
  MembershipStatus,
  MessageDirection,
  MessageStatus,
  MessageType,
  UserStatus,
} from '@whatsapp-saas/database';
import { createApp } from '../app.js';
import { parseApiEnv } from '../config/env.js';
import { createLogger } from '../common/logger/logger.js';
import { hashPassword } from '../modules/auth/auth.crypto.js';
import { createRealtimeGateway, type RealtimeGateway } from '../realtime/socket.server.js';
import type { RealtimeEventPublisher } from '../realtime/realtime.events.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];
const authAuditUrl = process.env['AUTH_DATABASE_URL'] ?? adminUrl;
const platformAdminUrl = process.env['PLATFORM_ADMIN_DATABASE_URL'] ?? adminUrl;
const ingestUrl = process.env['INGEST_DATABASE_URL'] ?? adminUrl;

function extractCookies(setCookieHeader: string[] | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const line of setCookieHeader ?? []) {
    const first = line.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0) {
      cookies[first.slice(0, eq)] = first.slice(eq + 1);
    }
  }
  return cookies;
}

describe('Phase 9: Shared Inbox & Socket.IO Realtime Integration', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  let authAuditDb: DatabaseService;
  let platformAdminDb: DatabaseService;
  let ingestDb: DatabaseService;
  let realtimeGateway: RealtimeGateway;
  let httpServer: ReturnType<ReturnType<typeof createApp>['listen']>;
  let baseUrl: string;
  let app: ReturnType<typeof createApp>;

  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    if (!adminUrl || !appUrl) {
      throw new Error('DATABASE_URL and APP_DATABASE_URL are required');
    }

    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl });
    authAuditDb = createDatabaseService({ databaseUrl: authAuditUrl! });
    platformAdminDb = createDatabaseService({ databaseUrl: platformAdminUrl! });
    ingestDb = createDatabaseService({ databaseUrl: ingestUrl! });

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
      APP_DATABASE_URL: appUrl,
      AUTH_DATABASE_URL: authAuditUrl!,
      PLATFORM_ADMIN_DATABASE_URL: platformAdminUrl!,
      INGEST_DATABASE_URL: ingestUrl!,
      REDIS_URL: undefined,
    });
    const logger = createLogger('silent', 'api-phase9-test');

    const publisherProxy: RealtimeEventPublisher = {
      publishOutboxEvents: (tenantId, events) =>
        realtimeGateway.publisher.publishOutboxEvents(tenantId, events),
    };

    app = createApp({
      env,
      logger,
      prisma: appDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      ingestDb,
      realtimePublisher: publisherProxy,
    });

    httpServer = app.listen(0);
    const addr = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    realtimeGateway = await createRealtimeGateway({
      httpServer,
      env,
      prisma: appDb.client,
      db: appDb,
      logger,
    });
  });

  afterAll(async () => {
    if (realtimeGateway) {
      await realtimeGateway.close();
    }
    if (httpServer) {
      await new Promise<void>((resolveClose) => httpServer.close(() => resolveClose()));
    }
    if (adminDb && createdTenantIds.length > 0) {
      await adminDb.client.tenant.deleteMany({ where: { id: { in: createdTenantIds } } });
    }
    if (adminDb && createdUserIds.length > 0) {
      await adminDb.client.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await Promise.all([
      adminDb?.disconnect(),
      appDb?.disconnect(),
      authAuditDb?.disconnect(),
      platformAdminDb?.disconnect(),
      ingestDb?.disconnect(),
    ]);
  });

  async function seedUserAndTenant(label: string) {
    const password = `Pass!${suffix}123`;
    const passwordHash = await hashPassword(password);
    const tenant = await adminDb.client.tenant.create({
      data: { name: `P9 Tenant ${label} ${suffix}`, slug: `p9-${label}-${suffix}` },
    });
    createdTenantIds.push(tenant.id);

    const role = await adminDb.client.role.findFirstOrThrow({
      where: { name: 'Tenant Owner', isSystem: true },
    });

    const user = await adminDb.client.user.create({
      data: {
        email: `p9-${label}-${suffix}@example.com`,
        passwordHash,
        name: `User ${label}`,
        status: UserStatus.ACTIVE,
        emailVerifiedAt: new Date(),
      },
    });
    createdUserIds.push(user.id);

    await adminDb.client.tenantMembership.create({
      data: {
        tenantId: tenant.id,
        userId: user.id,
        roleId: role.id,
        status: MembershipStatus.ACTIVE,
      },
    });

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password });
    expect(loginRes.status).toBe(200);
    const setCookies = loginRes.headers['set-cookie'] as unknown as string[];
    const cookies = extractCookies(setCookies);
    const cookieHeader = `wa_access=${cookies['wa_access']}; wa_csrf=${cookies['wa_csrf']}`;
    return {
      tenant,
      user,
      cookieHeader,
      csrf: cookies['wa_csrf']!,
      accessCookie: cookies['wa_access']!,
    };
  }

  it('supports conversation listing, filtering, assignment, status, read state, cross-tenant isolation & Socket.IO realtime', async () => {
    const tenantA = await seedUserAndTenant('a');
    const tenantB = await seedUserAndTenant('b');

    const wabaA = await adminDb.client.whatsappBusinessAccount.create({
      data: {
        tenantId: tenantA.tenant.id,
        metaWabaId: `p9_waba_a_${suffix}`,
        displayName: 'WABA A',
        status: 'CONNECTED',
      },
    });
    const phoneA = await adminDb.client.phoneNumber.create({
      data: {
        tenantId: tenantA.tenant.id,
        wabaId: wabaA.id,
        metaPhoneNumberId: `p9_pn_a_${suffix}`,
        displayPhoneNumber: '+91 98000 11111',
        status: 'CONNECTED',
      },
    });

    const contact1 = await adminDb.client.contact.create({
      data: {
        tenantId: tenantA.tenant.id,
        phoneE164: '+919800022221',
        name: 'Aarav Sharma',
        consentStatus: ConsentStatus.OPTED_IN,
      },
    });
    const contact2 = await adminDb.client.contact.create({
      data: {
        tenantId: tenantA.tenant.id,
        phoneE164: '+919800022222',
        name: 'Bhavna Verma',
        consentStatus: ConsentStatus.UNKNOWN,
      },
    });

    const conv1 = await adminDb.client.conversation.create({
      data: {
        tenantId: tenantA.tenant.id,
        phoneNumberId: phoneA.id,
        contactId: contact1.id,
        status: ConversationStatus.OPEN,
        unreadCount: 2,
        lastMessagePreview: 'Hello from Aarav',
        lastMessageAt: new Date(Date.now() - 1_000),
      },
    });
    const conv2 = await adminDb.client.conversation.create({
      data: {
        tenantId: tenantA.tenant.id,
        phoneNumberId: phoneA.id,
        contactId: contact2.id,
        status: ConversationStatus.CLOSED,
        unreadCount: 0,
        lastMessagePreview: 'Closed thread',
        lastMessageAt: new Date(Date.now() - 10_000),
        closedAt: new Date(),
      },
    });

    await adminDb.client.message.create({
      data: {
        tenantId: tenantA.tenant.id,
        conversationId: conv1.id,
        wabaId: wabaA.id,
        phoneNumberId: phoneA.id,
        contactId: contact1.id,
        direction: MessageDirection.INBOUND,
        type: MessageType.TEXT,
        status: MessageStatus.DELIVERED,
        payloadJson: { text: { body: 'Hello from Aarav' } },
      },
    });

    // 1. Listing, search, unread, status filters & pagination
    const listAll = await request(app)
      .get('/api/v1/conversations?limit=1')
      .set('Cookie', tenantA.cookieHeader);
    expect(listAll.status).toBe(200);
    expect(listAll.body.data.items).toHaveLength(1);
    expect(listAll.body.data.hasMore).toBe(true);
    expect(listAll.body.data.unreadConversations).toBe(1);

    const searchRes = await request(app)
      .get('/api/v1/conversations?search=Aarav&unreadOnly=true')
      .set('Cookie', tenantA.cookieHeader);
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.data.items).toHaveLength(1);
    expect(searchRes.body.data.items[0].id).toBe(conv1.id);

    const closedRes = await request(app)
      .get('/api/v1/conversations?status=CLOSED')
      .set('Cookie', tenantA.cookieHeader);
    expect(closedRes.status).toBe(200);
    expect(closedRes.body.data.items.map((c: { id: string }) => c.id)).toEqual([conv2.id]);

    // 2. Cross-tenant isolation on REST
    const crossList = await request(app)
      .get('/api/v1/conversations')
      .set('Cookie', tenantB.cookieHeader);
    expect(crossList.status).toBe(200);
    expect(crossList.body.data.items).toHaveLength(0);

    const crossGet = await request(app)
      .get(`/api/v1/conversations/${conv1.id}`)
      .set('Cookie', tenantB.cookieHeader);
    expect(crossGet.status).toBe(404);

    // 3. Reject assigning cross-tenant user
    const badAssign = await request(app)
      .patch(`/api/v1/conversations/${conv1.id}/assignment`)
      .set('Cookie', tenantA.cookieHeader)
      .set('X-CSRF-Token', tenantA.csrf)
      .send({ assignedUserId: tenantB.user.id });
    expect(badAssign.status).toBe(400);

    // 4. Socket.IO authentication & rejection of unauthenticated / expired session
    await expect(
      new Promise<void>((resolveOk, rejectErr) => {
        const unauthSocket = ioClient(baseUrl, {
          path: '/socket.io',
          transports: ['websocket'],
          reconnection: false,
        });
        unauthSocket.on('connect', () => {
          unauthSocket.disconnect();
          rejectErr(new Error('Unauthenticated socket should not connect'));
        });
        unauthSocket.on('connect_error', () => {
          unauthSocket.disconnect();
          resolveOk();
        });
      }),
    ).resolves.toBeUndefined();

    // Connect authenticated Tenant A and Tenant B sockets
    const connectSocket = (cookie: string): Promise<ClientSocket> =>
      new Promise((resolveConn, rejectConn) => {
        const sock = ioClient(baseUrl, {
          path: '/socket.io',
          transports: ['websocket'],
          reconnection: false,
          extraHeaders: { Cookie: cookie },
        });
        sock.on('connect', () => resolveConn(sock));
        sock.on('connect_error', (err) => rejectConn(err));
      });

    const socketA = await connectSocket(`wa_access=${tenantA.accessCookie}`);
    const socketB = await connectSocket(`wa_access=${tenantB.accessCookie}`);

    try {
      // Cross-tenant conversation:subscribe must be denied
      const crossSubAck = await new Promise<{ ok: boolean; error?: string }>((resAck) => {
        socketB.emit('conversation:subscribe', { conversationId: conv1.id }, resAck);
      });
      expect(crossSubAck.ok).toBe(false);

      const validSubAck = await new Promise<{ ok: boolean; error?: string }>((resAck) => {
        socketA.emit('conversation:subscribe', { conversationId: conv1.id }, resAck);
      });
      expect(validSubAck.ok).toBe(true);

      const tenantAReceived: string[] = [];
      const tenantBReceived: string[] = [];
      socketA.on('conversation.assigned', () => tenantAReceived.push('conversation.assigned'));
      socketA.on('conversation.closed', () => tenantAReceived.push('conversation.closed'));
      socketA.on('conversation.reopened', () => tenantAReceived.push('conversation.reopened'));
      socketA.on('conversation.unread.updated', () =>
        tenantAReceived.push('conversation.unread.updated'),
      );
      socketA.on('message.created', () => tenantAReceived.push('message.created'));

      socketB.on('conversation.assigned', () => tenantBReceived.push('conversation.assigned'));
      socketB.on('message.created', () => tenantBReceived.push('message.created'));

      // 5. Assign, close, reopen, mark read, and send message -> realtime + OutboxEvent published
      const assignRes = await request(app)
        .patch(`/api/v1/conversations/${conv1.id}/assignment`)
        .set('Cookie', tenantA.cookieHeader)
        .set('X-CSRF-Token', tenantA.csrf)
        .send({ assignedUserId: tenantA.user.id });
      expect(assignRes.status).toBe(200);
      expect(assignRes.body.data.conversation.assignedUserId).toBe(tenantA.user.id);

      const closeRes = await request(app)
        .patch(`/api/v1/conversations/${conv1.id}/status`)
        .set('Cookie', tenantA.cookieHeader)
        .set('X-CSRF-Token', tenantA.csrf)
        .send({ status: 'CLOSED' });
      expect(closeRes.status).toBe(200);
      expect(closeRes.body.data.conversation.status).toBe('CLOSED');

      const reopenRes = await request(app)
        .patch(`/api/v1/conversations/${conv1.id}/status`)
        .set('Cookie', tenantA.cookieHeader)
        .set('X-CSRF-Token', tenantA.csrf)
        .send({ status: 'OPEN' });
      expect(reopenRes.status).toBe(200);
      expect(reopenRes.body.data.conversation.status).toBe('OPEN');

      const readRes = await request(app)
        .post(`/api/v1/conversations/${conv1.id}/read`)
        .set('Cookie', tenantA.cookieHeader)
        .set('X-CSRF-Token', tenantA.csrf);
      expect(readRes.status).toBe(200);
      expect(readRes.body.data.conversation.unreadCount).toBe(0);

      const sendRes = await request(app)
        .post('/api/v1/messages/text')
        .set('Cookie', tenantA.cookieHeader)
        .set('X-CSRF-Token', tenantA.csrf)
        .send({
          contactId: contact1.id,
          phoneNumberId: phoneA.id,
          body: 'Reply from Shared Inbox',
        });
      expect(sendRes.status).toBe(202);

      await new Promise((r) => setTimeout(r, 150));

      expect(tenantAReceived).toContain('conversation.assigned');
      expect(tenantAReceived).toContain('conversation.closed');
      expect(tenantAReceived).toContain('conversation.reopened');
      expect(tenantAReceived).toContain('conversation.unread.updated');
      expect(tenantAReceived).toContain('message.created');
      expect(tenantBReceived).toHaveLength(0);

      const publishedCount = await adminDb.client.outboxEvent.count({
        where: { tenantId: tenantA.tenant.id, publishedAt: { not: null } },
      });
      expect(publishedCount).toBeGreaterThanOrEqual(5);

      const msgsRes = await request(app)
        .get(`/api/v1/conversations/${conv1.id}/messages`)
        .set('Cookie', tenantA.cookieHeader);
      expect(msgsRes.status).toBe(200);
      expect(msgsRes.body.data.items).toHaveLength(2);
      expect(msgsRes.body.data.items[0].mediaAssetId).toBeNull();
      expect(msgsRes.body.data.items[0].caption).toBeNull();

      // Verify mediaAssetId and caption are preserved on conversation messages
      const mediaAsset = await adminDb.client.mediaAsset.create({
        data: {
          tenantId: tenantA.tenant.id,
          origin: 'META_INBOUND',
          mediaType: 'IMAGE',
          mimeType: 'image/jpeg',
          originalFilename: 'photo.jpg',
          storageKey: `tenants/${tenantA.tenant.id}/media/2026/12/conv-test-${suffix}.jpg`,
          fileSize: 123,
          checksumSha256: 'a'.repeat(64),
          processingStatus: 'READY',
          scanStatus: 'SKIPPED',
        },
      });
      await adminDb.client.message.create({
        data: {
          tenantId: tenantA.tenant.id,
          conversationId: conv1.id,
          wabaId: wabaA.id,
          phoneNumberId: phoneA.id,
          contactId: contact1.id,
          direction: 'INBOUND',
          type: 'IMAGE',
          status: 'DELIVERED',
          purpose: 'whatsapp_inbound',
          mediaAssetId: mediaAsset.id,
          caption: 'Attached photo caption',
          payloadJson: { image: { id: 'meta_img_conv', mime_type: 'image/jpeg' } },
        },
      });

      const msgsWithMediaRes = await request(app)
        .get(`/api/v1/conversations/${conv1.id}/messages`)
        .set('Cookie', tenantA.cookieHeader);
      expect(msgsWithMediaRes.status).toBe(200);
      expect(msgsWithMediaRes.body.data.items).toHaveLength(3);
      const mediaItem = msgsWithMediaRes.body.data.items[2];
      expect(mediaItem.mediaAssetId).toBe(mediaAsset.id);
      expect(mediaItem.caption).toBe('Attached photo caption');
      expect(mediaItem.payload?.storageKey).toBeUndefined();

      // 6. OutboxEvent recovery after simulated Redis failure / worker crash
      const socketAForRecovery = await connectSocket(`wa_access=${tenantA.accessCookie}`);
      try {
        const recoveredEvents: string[] = [];
        socketAForRecovery.on('conversation.updated', () =>
          recoveredEvents.push('conversation.updated'),
        );
        const unpublished = await adminDb.client.outboxEvent.create({
          data: {
            tenantId: tenantA.tenant.id,
            eventType: 'conversation.updated',
            aggregateId: conv1.id,
            payloadJson: { conversationId: conv1.id, status: 'OPEN' },
            publishedAt: null,
          },
        });
        const recoveredCount = await realtimeGateway.recoverPendingOutboxEvents(
          tenantA.tenant.id,
          50,
        );
        expect(recoveredCount).toBeGreaterThanOrEqual(1);
        await new Promise((r) => setTimeout(r, 100));
        expect(recoveredEvents).toContain('conversation.updated');
        const afterRec = await adminDb.client.outboxEvent.findUniqueOrThrow({
          where: { id: unpublished.id },
        });
        expect(afterRec.publishedAt).not.toBeNull();
      } finally {
        socketAForRecovery.disconnect();
      }

      // 7. Revoked/expired session disconnects active sockets on revalidation & rejects new connections
      const socketRevokeCheck = await connectSocket(`wa_access=${tenantB.accessCookie}`);
      await request(app)
        .post('/api/v1/auth/logout')
        .set('Cookie', tenantB.cookieHeader)
        .set('X-CSRF-Token', tenantB.csrf);
      const disconnectedCount = await realtimeGateway.revalidateActiveSockets();
      expect(disconnectedCount).toBeGreaterThanOrEqual(1);
      await new Promise((r) => setTimeout(r, 100));
      expect(socketRevokeCheck.connected).toBe(false);
      await expect(connectSocket(`wa_access=${tenantB.accessCookie}`)).rejects.toThrow();
    } finally {
      socketA.disconnect();
      socketB.disconnect();
    }
  });
});
