import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ConsentStatus,
  ConversationStatus,
  createDatabaseService,
  type DatabaseService,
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
import { createApp } from '../app.js';
import { createLogger } from '../common/logger/logger.js';
import { parseApiEnv } from '../config/env.js';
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
    if (eq > 0) cookies[first.slice(0, eq)] = first.slice(eq + 1);
  }
  return cookies;
}

function toCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

describe('WhatsApp Quoted Replies API Integration', () => {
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
  let tenantBId = '';
  let ownerAEmail = '';
  let ownerBEmail = '';
  let contactAId = '';
  let contactBId = '';
  let convAId = '';
  let inboundTextMsgId = '';
  let inboundImgMsgId = '';
  let localNoWamidMsgId = '';
  let tenantBMsgId = '';
  let mediaAssetAId = '';
  const password = 'QuotedReplyPass123!';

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
    app = createApp({
      env,
      prisma: adminDb.client,
      db: appDb,
      authAuditDb,
      platformAdminDb,
      ingestDb,
      logger: createLogger('silent'),
      outboundMessageDispatcher: {
        enqueue: async () => {},
      },
      mailAdapter: {
        sendVerificationEmail: async () => {},
        sendPasswordResetEmail: async () => {},
      },
    });

    const plan = await adminDb.client.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    const ownerRole = await adminDb.client.role.findFirstOrThrow({
      where: { name: 'Tenant Owner', tenantId: null },
    });

    const [tA, tB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `Quote A ${suffix}`, slug: `quote-a-${suffix}`, planId: plan.id },
      }),
      adminDb.client.tenant.create({
        data: { name: `Quote B ${suffix}`, slug: `quote-b-${suffix}`, planId: plan.id },
      }),
    ]);
    tenantAId = tA.id;
    tenantBId = tB.id;
    createdTenantIds.push(tenantAId, tenantBId);

    ownerAEmail = `quote-a-${suffix}@test.local`;
    ownerBEmail = `quote-b-${suffix}@test.local`;
    const pwHash = await hashPassword(password);
    const [uA, uB] = await Promise.all([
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
    ]);
    createdUserIds.push(uA.id, uB.id);

    await adminDb.client.tenantMembership.createMany({
      data: [
        {
          tenantId: tenantAId,
          userId: uA.id,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
        {
          tenantId: tenantBId,
          userId: uB.id,
          roleId: ownerRole.id,
          status: MembershipStatus.ACTIVE,
        },
      ],
    });

    const [wabaA, wabaB] = await Promise.all([
      adminDb.client.whatsappBusinessAccount.create({
        data: {
          tenantId: tenantAId,
          metaWabaId: `waba-qa-${suffix}`,
          displayName: 'QA WABA',
          status: WabaStatus.CONNECTED,
        },
      }),
      adminDb.client.whatsappBusinessAccount.create({
        data: {
          tenantId: tenantBId,
          metaWabaId: `waba-qb-${suffix}`,
          displayName: 'QB WABA',
          status: WabaStatus.CONNECTED,
        },
      }),
    ]);

    const [pnA, pnB] = await Promise.all([
      adminDb.client.phoneNumber.create({
        data: {
          tenantId: tenantAId,
          wabaId: wabaA.id,
          metaPhoneNumberId: `pn-qa-${suffix}`,
          displayPhoneNumber: '+15551110001',
          status: PhoneNumberStatus.CONNECTED,
        },
      }),
      adminDb.client.phoneNumber.create({
        data: {
          tenantId: tenantBId,
          wabaId: wabaB.id,
          metaPhoneNumberId: `pn-qb-${suffix}`,
          displayPhoneNumber: '+15551110002',
          status: PhoneNumberStatus.CONNECTED,
        },
      }),
    ]);

    const [cA, cB] = await Promise.all([
      adminDb.client.contact.create({
        data: {
          tenantId: tenantAId,
          phoneE164: `+1555700${Math.floor(1000 + Math.random() * 8999)}`,
          name: 'Customer Alice',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
      adminDb.client.contact.create({
        data: {
          tenantId: tenantBId,
          phoneE164: `+1555800${Math.floor(1000 + Math.random() * 8999)}`,
          name: 'Customer Bob',
          consentStatus: ConsentStatus.OPTED_IN,
        },
      }),
    ]);
    contactAId = cA.id;
    contactBId = cB.id;

    await adminDb.client.consentRecord.createMany({
      data: [
        {
          tenantId: tenantAId,
          contactId: contactAId,
          status: ConsentStatus.OPTED_IN,
          purpose: 'whatsapp_transactional',
          source: 'test',
        },
        {
          tenantId: tenantBId,
          contactId: contactBId,
          status: ConsentStatus.OPTED_IN,
          purpose: 'whatsapp_transactional',
          source: 'test',
        },
      ],
    });

    const [convA, convB] = await Promise.all([
      adminDb.client.conversation.create({
        data: {
          tenantId: tenantAId,
          phoneNumberId: pnA.id,
          contactId: contactAId,
          status: ConversationStatus.OPEN,
          lastMessageAt: new Date(),
        },
      }),
      adminDb.client.conversation.create({
        data: {
          tenantId: tenantBId,
          phoneNumberId: pnB.id,
          contactId: contactBId,
          status: ConversationStatus.OPEN,
          lastMessageAt: new Date(),
        },
      }),
    ]);
    convAId = convA.id;

    const now = new Date();
    const assetA = await adminDb.client.mediaAsset.create({
      data: {
        tenantId: tenantAId,
        mediaType: MediaType.IMAGE,
        origin: 'USER_UPLOAD',
        mimeType: 'image/png',
        originalFilename: 'reply-img.png',
        storageKey: `tenants/${tenantAId}/reply-${suffix}.png`,
        fileSize: 64,
        checksumSha256: `sha-qr-${suffix}`,
        processingStatus: MediaProcessingStatus.READY,
        scanStatus: MediaScanStatus.SKIPPED,
      },
    });
    mediaAssetAId = assetA.id;

    const inText = await adminDb.client.message.create({
      data: {
        tenantId: tenantAId,
        conversationId: convAId,
        wabaId: wabaA.id,
        phoneNumberId: pnA.id,
        contactId: contactAId,
        direction: MessageDirection.INBOUND,
        type: MessageType.TEXT,
        status: MessageStatus.DELIVERED,
        purpose: 'whatsapp_inbound',
        metaMessageId: `wamid.in.text.${suffix}`,
        payloadJson: { body: 'Original question from Alice' },
        deliveredAt: now,
      },
    });
    inboundTextMsgId = inText.id;

    const inImg = await adminDb.client.message.create({
      data: {
        tenantId: tenantAId,
        conversationId: convAId,
        wabaId: wabaA.id,
        phoneNumberId: pnA.id,
        contactId: contactAId,
        direction: MessageDirection.INBOUND,
        type: MessageType.IMAGE,
        status: MessageStatus.DELIVERED,
        purpose: 'whatsapp_inbound',
        caption: 'Product photo',
        metaMessageId: `wamid.in.img.${suffix}`,
        payloadJson: { image: { caption: 'Product photo' } },
        deliveredAt: now,
      },
    });
    inboundImgMsgId = inImg.id;

    const noWamid = await adminDb.client.message.create({
      data: {
        tenantId: tenantAId,
        conversationId: convAId,
        wabaId: wabaA.id,
        phoneNumberId: pnA.id,
        contactId: contactAId,
        direction: MessageDirection.OUTBOUND,
        type: MessageType.TEXT,
        status: MessageStatus.QUEUED,
        purpose: 'whatsapp_transactional',
        metaMessageId: null,
        payloadJson: { body: 'Not sent yet' },
      },
    });
    localNoWamidMsgId = noWamid.id;

    const msgB = await adminDb.client.message.create({
      data: {
        tenantId: tenantBId,
        conversationId: convB.id,
        wabaId: wabaB.id,
        phoneNumberId: pnB.id,
        contactId: contactBId,
        direction: MessageDirection.INBOUND,
        type: MessageType.TEXT,
        status: MessageStatus.DELIVERED,
        purpose: 'whatsapp_inbound',
        metaMessageId: `wamid.in.b.${suffix}`,
        payloadJson: { body: 'Tenant B secret message' },
        deliveredAt: now,
      },
    });
    tenantBMsgId = msgB.id;
  });

  afterAll(async () => {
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

  it('persists quoted reply relationships for text and media, rejects cross-tenant or missing-wamid targets, and returns previews in conversation messages', async () => {
    const cookiesA = await loginAs(ownerAEmail);

    // 1. Reply to inbound text message
    const textReplyRes = await request(app)
      .post('/api/v1/messages/text')
      .set('Cookie', toCookieHeader(cookiesA))
      .set('X-CSRF-Token', cookiesA['wa_csrf']!)
      .send({
        contactId: contactAId,
        body: 'Answering your question',
        purpose: 'whatsapp_transactional',
        replyToMessageId: inboundTextMsgId,
      });
    expect(textReplyRes.status).toBe(202);
    expect(textReplyRes.body.data.message.replyToMessageId).toBe(inboundTextMsgId);
    expect(textReplyRes.body.data.message.replyToMetaMessageId).toBe(`wamid.in.text.${suffix}`);
    expect(textReplyRes.body.data.message.replyToMessage.textPreview).toBe(
      'Original question from Alice',
    );

    // 2. Reply to inbound image message with outbound media
    const mediaReplyRes = await request(app)
      .post('/api/v1/messages/media')
      .set('Cookie', toCookieHeader(cookiesA))
      .set('X-CSRF-Token', cookiesA['wa_csrf']!)
      .send({
        contactId: contactAId,
        mediaAssetId: mediaAssetAId,
        caption: 'Updated brochure',
        purpose: 'whatsapp_transactional',
        replyToMessageId: inboundImgMsgId,
      });
    expect(mediaReplyRes.status).toBe(202);
    expect(mediaReplyRes.body.data.message.replyToMessageId).toBe(inboundImgMsgId);
    expect(mediaReplyRes.body.data.message.replyToMetaMessageId).toBe(`wamid.in.img.${suffix}`);

    // 3. Cross-tenant reply target is rejected -> 404
    const crossRes = await request(app)
      .post('/api/v1/messages/text')
      .set('Cookie', toCookieHeader(cookiesA))
      .set('X-CSRF-Token', cookiesA['wa_csrf']!)
      .send({
        contactId: contactAId,
        body: 'Attempt cross-tenant quote',
        purpose: 'whatsapp_transactional',
        replyToMessageId: tenantBMsgId,
      });
    expect(crossRes.status).toBe(404);

    // 4. Target without metaMessageId is rejected -> 422
    const noWamidRes = await request(app)
      .post('/api/v1/messages/text')
      .set('Cookie', toCookieHeader(cookiesA))
      .set('X-CSRF-Token', cookiesA['wa_csrf']!)
      .send({
        contactId: contactAId,
        body: 'Quote unsent message',
        purpose: 'whatsapp_transactional',
        replyToMessageId: localNoWamidMsgId,
      });
    expect(noWamidRes.status).toBe(422);

    // 5. Conversation messages endpoint returns replyToMessage preview
    const listRes = await request(app)
      .get(`/api/v1/conversations/${convAId}/messages`)
      .set('Cookie', toCookieHeader(cookiesA));
    expect(listRes.status).toBe(200);
    const items = listRes.body.data.items as Array<{
      id: string;
      replyToMessageId: string | null;
      replyToMetaMessageId: string | null;
      replyToMessage: { textPreview: string | null } | null;
    }>;
    const quotedItem = items.find((m) => m.id === textReplyRes.body.data.message.id);
    expect(quotedItem?.replyToMessageId).toBe(inboundTextMsgId);
    expect(quotedItem?.replyToMessage?.textPreview).toBe('Original question from Alice');
  });
});
