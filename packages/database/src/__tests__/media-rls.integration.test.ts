import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabaseService,
  type DatabaseService,
  MediaOrigin,
  MediaProcessingStatus,
  MediaScanStatus,
  MediaType,
  MessageDirection,
  MessageStatus,
  MessageType,
  PhoneNumberStatus,
  WabaStatus,
} from '../index.js';

if (!process.env['DATABASE_URL'] || !process.env['APP_DATABASE_URL']) {
  dotenv.config({ path: resolve(import.meta.dirname, '../../../../.env') });
}

const adminUrl = process.env['DATABASE_URL'];
const appUrl = process.env['APP_DATABASE_URL'];

if (!adminUrl || !appUrl) {
  throw new Error('DATABASE_URL and APP_DATABASE_URL are required for media RLS integration tests');
}

describe('Phase 2: MediaAsset & MediaAssetMetaUpload RLS Integration', () => {
  let adminDb: DatabaseService;
  let appDb: DatabaseService;
  const suffix = randomUUID().slice(0, 8);
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    adminDb = createDatabaseService({ databaseUrl: adminUrl });
    appDb = createDatabaseService({ databaseUrl: appUrl, maxPoolSize: 2 });
    await Promise.all([adminDb.connect(), appDb.connect()]);
  });

  afterAll(async () => {
    if (createdTenantIds.length > 0) {
      await adminDb.client.message.deleteMany({
        where: { tenantId: { in: createdTenantIds } },
      });
      await adminDb.client.tenant.deleteMany({
        where: { id: { in: createdTenantIds } },
      });
    }
    await Promise.all([appDb.disconnect(), adminDb.disconnect()]);
  });

  it('enforces RLS isolation, composite FKs, per-phone Meta upload caching, and nullable Message.mediaAssetId', async () => {
    const [tenantA, tenantB] = await Promise.all([
      adminDb.client.tenant.create({
        data: { name: `Media A ${suffix}`, slug: `media-a-${suffix}` },
      }),
      adminDb.client.tenant.create({
        data: { name: `Media B ${suffix}`, slug: `media-b-${suffix}` },
      }),
    ]);
    createdTenantIds.push(tenantA.id, tenantB.id);

    const [wabaA, wabaB] = await Promise.all([
      adminDb.client.whatsappBusinessAccount.create({
        data: {
          tenantId: tenantA.id,
          metaWabaId: `waba-media-a-${suffix}`,
          displayName: 'WABA A',
          status: WabaStatus.CONNECTED,
          credentialRef: 'enc:v1:test',
        },
      }),
      adminDb.client.whatsappBusinessAccount.create({
        data: {
          tenantId: tenantB.id,
          metaWabaId: `waba-media-b-${suffix}`,
          displayName: 'WABA B',
          status: WabaStatus.CONNECTED,
          credentialRef: 'enc:v1:test',
        },
      }),
    ]);

    const [phoneA1, phoneA2, phoneB1] = await Promise.all([
      adminDb.client.phoneNumber.create({
        data: {
          tenantId: tenantA.id,
          wabaId: wabaA.id,
          metaPhoneNumberId: `pn-a1-${suffix}`,
          displayPhoneNumber: '+91 9000000001',
          status: PhoneNumberStatus.CONNECTED,
        },
      }),
      adminDb.client.phoneNumber.create({
        data: {
          tenantId: tenantA.id,
          wabaId: wabaA.id,
          metaPhoneNumberId: `pn-a2-${suffix}`,
          displayPhoneNumber: '+91 9000000002',
          status: PhoneNumberStatus.CONNECTED,
        },
      }),
      adminDb.client.phoneNumber.create({
        data: {
          tenantId: tenantB.id,
          wabaId: wabaB.id,
          metaPhoneNumberId: `pn-b1-${suffix}`,
          displayPhoneNumber: '+91 9000000003',
          status: PhoneNumberStatus.CONNECTED,
        },
      }),
    ]);

    const [contactA, contactB] = await Promise.all([
      adminDb.client.contact.create({
        data: { tenantId: tenantA.id, phoneE164: '+919800000001', name: 'Contact A' },
      }),
      adminDb.client.contact.create({
        data: { tenantId: tenantB.id, phoneE164: '+919800000002', name: 'Contact B' },
      }),
    ]);

    const [convA, convB] = await Promise.all([
      adminDb.client.conversation.create({
        data: { tenantId: tenantA.id, phoneNumberId: phoneA1.id, contactId: contactA.id },
      }),
      adminDb.client.conversation.create({
        data: { tenantId: tenantB.id, phoneNumberId: phoneB1.id, contactId: contactB.id },
      }),
    ]);

    // 1. Create MediaAsset for Tenant A and Tenant B under app_user RLS
    const assetA = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.mediaAsset.create({
        data: {
          tenantId: tenantA.id,
          origin: MediaOrigin.USER_UPLOAD,
          mediaType: MediaType.DOCUMENT,
          mimeType: 'application/pdf',
          originalFilename: 'brochure.pdf',
          storageKey: `tenants/${tenantA.id}/media/2026/12/${randomUUID()}.pdf`,
          fileSize: 2048,
          checksumSha256: 'a'.repeat(64),
          processingStatus: MediaProcessingStatus.READY,
          scanStatus: MediaScanStatus.SKIPPED,
        },
      }),
    );

    const assetB = await appDb.withTenantContext(tenantB.id, (tx) =>
      tx.mediaAsset.create({
        data: {
          tenantId: tenantB.id,
          origin: MediaOrigin.META_INBOUND,
          mediaType: MediaType.IMAGE,
          mimeType: 'image/png',
          originalFilename: 'photo.png',
          storageKey: `tenants/${tenantB.id}/media/2026/12/${randomUUID()}.png`,
          fileSize: 1024,
          checksumSha256: 'b'.repeat(64),
          processingStatus: MediaProcessingStatus.READY,
          scanStatus: MediaScanStatus.CLEAN,
        },
      }),
    );

    // 2. Tenant A cannot read, update, or delete Tenant B's MediaAsset
    const tenantAReadsB = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.mediaAsset.findUnique({ where: { id: assetB.id } }),
    );
    expect(tenantAReadsB).toBeNull();

    const tenantAUpdateB = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.mediaAsset.updateMany({
        where: { id: assetB.id },
        data: { originalFilename: 'hacked.png' },
      }),
    );
    expect(tenantAUpdateB.count).toBe(0);

    const tenantADeleteB = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.mediaAsset.deleteMany({ where: { id: assetB.id } }),
    );
    expect(tenantADeleteB.count).toBe(0);

    // 2b. Tenant A cannot INSERT MediaAsset or MediaAssetMetaUpload for Tenant B under app_user RLS WITH CHECK
    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.mediaAsset.create({
          data: {
            tenantId: tenantB.id,
            origin: MediaOrigin.USER_UPLOAD,
            mediaType: MediaType.IMAGE,
            mimeType: 'image/png',
            originalFilename: 'forged.png',
            storageKey: `tenants/${tenantB.id}/media/2026/12/${randomUUID()}.png`,
            fileSize: 512,
            checksumSha256: 'c'.repeat(64),
            processingStatus: MediaProcessingStatus.READY,
            scanStatus: MediaScanStatus.SKIPPED,
          },
        }),
      ),
    ).rejects.toThrow();

    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.mediaAssetMetaUpload.create({
          data: {
            tenantId: tenantB.id,
            mediaAssetId: assetB.id,
            phoneNumberId: phoneB1.id,
            metaMediaId: `forged-meta-${suffix}`,
            expiresAt: new Date(Date.now() + 86_400_000),
          },
        }),
      ),
    ).rejects.toThrow();

    // 3. Per-phone-number MediaAssetMetaUpload cache + RLS isolation
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const [uploadA1, uploadA2] = await appDb.withTenantContext(tenantA.id, async (tx) => {
      const u1 = await tx.mediaAssetMetaUpload.create({
        data: {
          tenantId: tenantA.id,
          mediaAssetId: assetA.id,
          phoneNumberId: phoneA1.id,
          metaMediaId: `meta-media-1-${suffix}`,
          expiresAt,
        },
      });
      const u2 = await tx.mediaAssetMetaUpload.create({
        data: {
          tenantId: tenantA.id,
          mediaAssetId: assetA.id,
          phoneNumberId: phoneA2.id,
          metaMediaId: `meta-media-2-${suffix}`,
          expiresAt,
        },
      });
      return [u1, u2];
    });
    expect(uploadA1.metaMediaId).not.toBe(uploadA2.metaMediaId);

    const tenantBReadsUpload = await appDb.withTenantContext(tenantB.id, (tx) =>
      tx.mediaAssetMetaUpload.findMany({ where: { mediaAssetId: assetA.id } }),
    );
    expect(tenantBReadsUpload).toHaveLength(0);

    // 4. Composite FK prevents Tenant A from attaching Tenant B's MediaAsset to Tenant A's Message
    await expect(
      appDb.withTenantContext(tenantA.id, (tx) =>
        tx.message.create({
          data: {
            tenantId: tenantA.id,
            conversationId: convA.id,
            wabaId: wabaA.id,
            phoneNumberId: phoneA1.id,
            contactId: contactA.id,
            direction: MessageDirection.OUTBOUND,
            type: MessageType.IMAGE,
            status: MessageStatus.QUEUED,
            mediaAssetId: assetB.id,
          },
        }),
      ),
    ).rejects.toThrow();

    // 5. Existing text Message without mediaAssetId continues working unchanged
    const textMsg = await appDb.withTenantContext(tenantA.id, (tx) =>
      tx.message.create({
        data: {
          tenantId: tenantA.id,
          conversationId: convA.id,
          wabaId: wabaA.id,
          phoneNumberId: phoneA1.id,
          contactId: contactA.id,
          direction: MessageDirection.OUTBOUND,
          type: MessageType.TEXT,
          status: MessageStatus.QUEUED,
          payloadJson: { body: 'Hello without media' },
        },
      }),
    );
    expect(textMsg.mediaAssetId).toBeNull();
    expect(textMsg.caption).toBeNull();

    // 6. Valid same-tenant MediaAsset attachment on Message succeeds
    const mediaMsgB = await appDb.withTenantContext(tenantB.id, (tx) =>
      tx.message.create({
        data: {
          tenantId: tenantB.id,
          conversationId: convB.id,
          wabaId: wabaB.id,
          phoneNumberId: phoneB1.id,
          contactId: contactB.id,
          direction: MessageDirection.INBOUND,
          type: MessageType.IMAGE,
          status: MessageStatus.DELIVERED,
          mediaAssetId: assetB.id,
          caption: 'Receipt photo',
        },
      }),
    );
    expect(mediaMsgB.mediaAssetId).toBe(assetB.id);
    expect(mediaMsgB.caption).toBe('Receipt photo');
  });
});
