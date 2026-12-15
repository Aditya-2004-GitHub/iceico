import { DelayedError, UnrecoverableError, Worker, type ConnectionOptions } from 'bullmq';
import {
  CampaignRecipientStatus,
  CampaignStatus,
  ConsentStatus,
  type DatabaseService,
  MediaProcessingStatus,
  MediaScanStatus,
  MediaType,
  MessageStatus,
  MessageType,
} from '@whatsapp-saas/database';
import { QUEUE_NAMES } from '@whatsapp-saas/shared-config';
import {
  CONSENT_RECORD_ORDER_BY,
  MARKETING_CONSENT_PURPOSES,
  resolveEffectiveMarketingConsent,
  resolveEffectiveTransactionalConsent,
  TRANSACTIONAL_CONSENT_PURPOSES,
} from '@whatsapp-saas/shared-utils';
import type { OutboundMessageJobPayload } from '@whatsapp-saas/shared-types';
import type { WorkerLogger } from '../logger.js';
import {
  buildWorkerOutboxCreateInput,
  type WorkerOutboxRecord,
  type WorkerRealtimePublisher,
} from '../realtime/outbox-publisher.js';
import { runWithWorkerTenantContext } from './bootstrap.queue.js';
import { syncCampaignRecipientFromMessageOutcome } from './campaign-recipient-sync.js';
import {
  decryptWorkerMetaCredential,
  type OutboundMediaMessageType,
  WorkerMetaSendError,
  type WorkerMetaSender,
} from '../meta/meta-sender.js';
import type { MediaStorageService } from '../media/media-storage.service.js';

export type OutboundProcessOutcome =
  'sent' | 'cancelled_consent' | 'cancelled_campaign' | 'skipped_idempotent';

export class RateLimitDeferredError extends Error {
  constructor(public readonly delayMs = 5_000) {
    super('Tenant outbound rate limit exceeded; deferred');
    this.name = 'RateLimitDeferredError';
  }
}

export interface TenantRateLimiter {
  consume: (tenantId: string) => Promise<{ allowed: boolean; retryAfterMs?: number }>;
}

export interface OutboundWorkerConfig {
  nodeEnv: string;
  metaAppId?: string;
  encryptionSecret: string;
  previousEncryptionSecret?: string;
  testAccessToken?: string;
  testWabaId?: string;
  maxAttempts?: number;
  mediaStorage?: MediaStorageService;
}

const MEDIA_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MEDIA_CACHE_SAFETY_BUFFER_MS = 5 * 60 * 1000;

function isOutboundMediaMessageType(type: MessageType): type is OutboundMediaMessageType {
  return type === MessageType.IMAGE || type === MessageType.DOCUMENT || type === MessageType.VIDEO;
}

function sanitizeFailureMessage(raw: string): string {
  return raw.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]').slice(0, 480);
}

function isConsentAllowed(
  purpose: string,
  contactConsentStatus: ConsentStatus,
  records: Array<{ purpose: string; status: ConsentStatus }>,
): boolean {
  if (purpose === 'whatsapp_marketing') {
    return (
      resolveEffectiveMarketingConsent(contactConsentStatus, records) === ConsentStatus.OPTED_IN
    );
  }

  return resolveEffectiveTransactionalConsent(records) !== ConsentStatus.OPTED_OUT;
}

export async function processOutboundMessageJob(
  db: DatabaseService,
  jobData: OutboundMessageJobPayload,
  sender: WorkerMetaSender,
  config: OutboundWorkerConfig,
  logger: WorkerLogger,
  rateLimiter?: TenantRateLimiter,
  realtimePublisher?: WorkerRealtimePublisher,
): Promise<{ outcome: OutboundProcessOutcome }> {
  const maxAttempts = config.maxAttempts ?? 5;

  const claimResult = await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
    const processingAt = new Date();
    const updated = await tx.message.updateMany({
      where: {
        id: jobData.messageId,
        tenantId: jobData.tenantId,
        status: MessageStatus.QUEUED,
        metaMessageId: null,
      },
      data: {
        status: MessageStatus.PROCESSING,
        attemptCount: { increment: 1 },
        processingStartedAt: processingAt,
      },
    });

    if (updated.count !== 1) {
      return null;
    }

    const message = await tx.message.findUniqueOrThrow({
      where: { id: jobData.messageId },
      include: {
        contact: {
          include: {
            consentRecords: {
              where: {
                purpose: {
                  in:
                    jobData.purpose === 'whatsapp_marketing'
                      ? [...MARKETING_CONSENT_PURPOSES]
                      : [...TRANSACTIONAL_CONSENT_PURPOSES],
                },
              },
              orderBy: CONSENT_RECORD_ORDER_BY,
              take: 1,
              select: { purpose: true, status: true },
            },
          },
        },
        phoneNumber: { select: { id: true, metaPhoneNumberId: true, status: true } },
        waba: { select: { id: true, metaWabaId: true, credentialRef: true, status: true } },
      },
    });

    const processingOutbox: WorkerOutboxRecord[] = [];
    if (realtimePublisher && tx.outboxEvent) {
      processingOutbox.push(
        await tx.outboxEvent.create({
          data: buildWorkerOutboxCreateInput(
            jobData.tenantId,
            'message.status.updated',
            message.id,
            {
              conversationId: message.conversationId,
              messageId: message.id,
              status: MessageStatus.PROCESSING,
              updatedAt: processingAt.toISOString(),
            },
          ),
        }),
      );
    }

    return { message, processingOutbox };
  });

  const claimed = claimResult?.message ?? null;
  if (!claimed) {
    logger.info(
      { messageId: jobData.messageId, tenantId: jobData.tenantId },
      'Skipping duplicate or already-handled outbound message job',
    );
    return { outcome: 'skipped_idempotent' };
  }

  if (realtimePublisher && claimResult && claimResult.processingOutbox.length > 0) {
    await realtimePublisher.publishOutboxEvents(jobData.tenantId, claimResult.processingOutbox);
  }

  // 1. Re-check consent immediately before dispatch
  if (
    !claimed.contact ||
    claimed.contact.deletedAt !== null ||
    !isConsentAllowed(
      claimed.purpose,
      claimed.contact.consentStatus,
      claimed.contact.consentRecords,
    )
  ) {
    const cancelledOutbox = await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
      const updated = await tx.message.update({
        where: { id: claimed.id },
        data: {
          status: MessageStatus.CANCELLED,
          cancelledAt: new Date(),
          processingStartedAt: null,
          failureCode: 'CONSENT_REVOKED',
          failureMessage: 'Recipient consent no longer permits sending this message',
        },
        select: {
          id: true,
          conversationId: true,
          status: true,
          cancelledAt: true,
          failureCode: true,
          failureMessage: true,
        },
      });
      await tx.messageEvent.create({
        data: {
          tenantId: jobData.tenantId,
          messageId: claimed.id,
          previousStatus: MessageStatus.PROCESSING,
          eventType: MessageStatus.CANCELLED,
          source: 'worker_consent_recheck',
        },
      });
      await syncCampaignRecipientFromMessageOutcome(
        tx,
        jobData.tenantId,
        claimed.id,
        MessageStatus.CANCELLED,
        {
          overrideStatus: CampaignRecipientStatus.SKIPPED,
          errorCode: 'CONSENT_REVOKED',
          failureMessage: 'Recipient consent no longer permits sending this message',
        },
      );
      return [
        await tx.outboxEvent.create({
          data: buildWorkerOutboxCreateInput(
            jobData.tenantId,
            'message.status.updated',
            updated.id,
            {
              conversationId: updated.conversationId,
              messageId: updated.id,
              status: updated.status,
              updatedAt: new Date().toISOString(),
              cancelledAt: updated.cancelledAt?.toISOString() ?? null,
              failureCode: updated.failureCode,
              failureMessage: updated.failureMessage,
            },
          ),
        }),
      ];
    });
    if (realtimePublisher) {
      await realtimePublisher.publishOutboxEvents(jobData.tenantId, cancelledOutbox);
    }

    logger.info(
      { messageId: claimed.id, tenantId: jobData.tenantId, purpose: claimed.purpose },
      'Cancelled outbound message due to consent recheck',
    );
    return { outcome: 'cancelled_consent' };
  }

  const payload =
    typeof claimed.payloadJson === 'object' &&
    claimed.payloadJson !== null &&
    !Array.isArray(claimed.payloadJson)
      ? (claimed.payloadJson as Record<string, unknown>)
      : {};

  // 1b. If linked to a campaign, verify campaign has not been cancelled
  if (typeof payload['campaignId'] === 'string') {
    const campaignId = payload['campaignId'];
    const campaignCancelled = await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
      const camp = await tx.campaign.findFirst({
        where: { id: campaignId, tenantId: jobData.tenantId },
        select: { status: true },
      });
      if (camp?.status !== CampaignStatus.CANCELLED && camp?.status !== CampaignStatus.CANCELED) {
        return null;
      }
      const updated = await tx.message.update({
        where: { id: claimed.id },
        data: {
          status: MessageStatus.CANCELLED,
          cancelledAt: new Date(),
          processingStartedAt: null,
          failureCode: 'CAMPAIGN_CANCELLED',
          failureMessage: 'Campaign was cancelled before outbound message dispatch',
        },
        select: {
          id: true,
          conversationId: true,
          status: true,
          cancelledAt: true,
          failureCode: true,
          failureMessage: true,
        },
      });
      await tx.messageEvent.create({
        data: {
          tenantId: jobData.tenantId,
          messageId: claimed.id,
          previousStatus: MessageStatus.PROCESSING,
          eventType: MessageStatus.CANCELLED,
          source: 'worker_campaign_cancel',
        },
      });
      await syncCampaignRecipientFromMessageOutcome(
        tx,
        jobData.tenantId,
        claimed.id,
        MessageStatus.CANCELLED,
        {
          errorCode: 'CAMPAIGN_CANCELLED',
          failureMessage: 'Campaign was cancelled before outbound message dispatch',
        },
      );
      return [
        await tx.outboxEvent.create({
          data: buildWorkerOutboxCreateInput(
            jobData.tenantId,
            'message.status.updated',
            updated.id,
            {
              conversationId: updated.conversationId,
              messageId: updated.id,
              status: updated.status,
              updatedAt: new Date().toISOString(),
              cancelledAt: updated.cancelledAt?.toISOString() ?? null,
              failureCode: updated.failureCode,
              failureMessage: updated.failureMessage,
            },
          ),
        }),
      ];
    });
    if (campaignCancelled) {
      if (realtimePublisher) {
        await realtimePublisher.publishOutboxEvents(jobData.tenantId, campaignCancelled);
      }
      return { outcome: 'cancelled_campaign' };
    }
  }

  // 2. Per-tenant rate control (retries do not bypass rate limits; Redis failures fail safely)
  if (rateLimiter) {
    let rateAllowed: boolean;
    let delayMs = 5_000;
    try {
      const rateCheck = await rateLimiter.consume(jobData.tenantId);
      rateAllowed = rateCheck.allowed;
      if (rateCheck.retryAfterMs && rateCheck.retryAfterMs > 0) {
        delayMs = rateCheck.retryAfterMs;
      }
    } catch {
      rateAllowed = false;
    }

    if (!rateAllowed) {
      await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
        await tx.message.update({
          where: { id: claimed.id },
          data: {
            status: MessageStatus.QUEUED,
            processingStartedAt: null,
            attemptCount: { decrement: 1 },
          },
        });
      });
      throw new RateLimitDeferredError(delayMs);
    }
  }

  // 3. Resolve Meta credentials securely
  if (!claimed.phoneNumber || !claimed.waba) {
    await markPermanentFailure(
      db,
      jobData.tenantId,
      claimed.id,
      'MISSING_SENDER_ASSET',
      'Missing connected phone number or WABA',
      realtimePublisher,
    );
    throw new UnrecoverableError('Missing connected phone number or WABA');
  }

  const isDevOrTest = config.nodeEnv === 'development' || config.nodeEnv === 'test';
  const hasTestToken = Boolean(config.testAccessToken);
  const wabaIdsMatch = Boolean(config.testWabaId && config.testWabaId === claimed.waba.metaWabaId);
  const devTestOverride =
    isDevOrTest && hasTestToken && wabaIdsMatch ? config.testAccessToken : null;
  const credentialSource = devTestOverride ? 'dev_test_env_override' : 'db_encrypted_credential';

  logger.info(
    {
      messageId: claimed.id,
      tenantId: jobData.tenantId,
      nodeEnv: config.nodeEnv,
      metaAppId: config.metaAppId ?? null,
      overrideEnabled: isDevOrTest && hasTestToken,
      configuredTestWabaId: config.testWabaId ?? null,
      wabaIdsMatch,
      credentialSource,
      metaWabaId: claimed.waba.metaWabaId,
      metaPhoneNumberId: claimed.phoneNumber.metaPhoneNumberId,
    },
    'Resolved Meta credential source for outbound dispatch',
  );

  const accessToken =
    devTestOverride ??
    decryptWorkerMetaCredential(
      claimed.waba.credentialRef,
      config.encryptionSecret,
      config.previousEncryptionSecret,
    );

  if (!accessToken) {
    await markPermanentFailure(
      db,
      jobData.tenantId,
      claimed.id,
      'META_CREDENTIAL_UNAVAILABLE',
      'WABA credential is missing or invalid',
      realtimePublisher,
    );
    throw new UnrecoverableError('WABA credential unavailable');
  }

  const recipientDigits = claimed.contact.phoneE164.replace(/^\+/, '');

  async function resolveOrUploadMetaMediaId(params: {
    mediaAssetId: string;
    senderPhone: { id: string; metaPhoneNumberId: string };
    accessToken: string;
    messageId: string;
    requiredMediaType?: MediaType;
  }): Promise<{
    metaMediaId: string;
    asset: {
      id: string;
      mediaType: MediaType;
      mimeType: string;
      originalFilename: string | null;
      storageKey: string;
      fileSize: number;
    };
  }> {
    if (!sender.uploadMedia) {
      throw new WorkerMetaSendError(
        'META_MEDIA_SENDER_UNSUPPORTED',
        'Worker Meta sender does not support media upload',
        'PERMANENT',
      );
    }

    const mediaContext = await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
      const asset = await tx.mediaAsset.findFirst({
        where: {
          id: params.mediaAssetId,
          tenantId: jobData.tenantId,
          deletedAt: null,
        },
        select: {
          id: true,
          mediaType: true,
          mimeType: true,
          originalFilename: true,
          storageKey: true,
          fileSize: true,
          processingStatus: true,
          scanStatus: true,
        },
      });
      if (
        !asset ||
        asset.processingStatus !== MediaProcessingStatus.READY ||
        asset.scanStatus === MediaScanStatus.INFECTED
      ) {
        return { asset: null, cachedUpload: null };
      }
      const cachedUpload = await tx.mediaAssetMetaUpload.findUnique({
        where: {
          tenantId_mediaAssetId_phoneNumberId: {
            tenantId: jobData.tenantId,
            mediaAssetId: asset.id,
            phoneNumberId: params.senderPhone.id,
          },
        },
        select: { metaMediaId: true, expiresAt: true },
      });
      return { asset, cachedUpload };
    });

    if (!mediaContext.asset) {
      throw new WorkerMetaSendError(
        'MEDIA_ASSET_UNAVAILABLE',
        'Media asset is missing, deleted, or not ready for sending',
        'PERMANENT',
      );
    }

    const asset = mediaContext.asset;
    if (params.requiredMediaType && asset.mediaType !== params.requiredMediaType) {
      throw new WorkerMetaSendError(
        'INVALID_MEDIA_ASSET_TYPE',
        `Media asset must be of type ${params.requiredMediaType}`,
        'PERMANENT',
      );
    }

    const cacheValid =
      mediaContext.cachedUpload !== null &&
      mediaContext.cachedUpload.expiresAt.getTime() > Date.now() + MEDIA_CACHE_SAFETY_BUFFER_MS;

    if (cacheValid && mediaContext.cachedUpload) {
      logger.info(
        {
          messageId: params.messageId,
          tenantId: jobData.tenantId,
          mediaAssetId: asset.id,
          phoneNumberId: params.senderPhone.id,
          mediaCacheHit: true,
        },
        'Reusing cached Meta media ID for outbound media message',
      );
      return { metaMediaId: mediaContext.cachedUpload.metaMediaId, asset };
    }

    if (!config.mediaStorage) {
      throw new WorkerMetaSendError(
        'MEDIA_STORAGE_UNAVAILABLE',
        'Worker media storage service is not configured',
        'PERMANENT',
      );
    }

    let objectStreamResult;
    try {
      objectStreamResult = await config.mediaStorage.getObjectStream(asset.storageKey);
    } catch (storageErr) {
      const errName = storageErr instanceof Error ? storageErr.name : '';
      if (errName === 'NoSuchKey' || errName === 'NotFound') {
        throw new WorkerMetaSendError(
          'MEDIA_OBJECT_NOT_FOUND',
          'Media object not found in private storage',
          'PERMANENT',
        );
      }
      throw new WorkerMetaSendError(
        'MEDIA_STORAGE_READ_FAILED',
        'Failed to stream media object from private storage',
        'TRANSIENT',
      );
    }

    const uploadResult = await sender.uploadMedia({
      phoneNumberId: params.senderPhone.metaPhoneNumberId,
      accessToken: params.accessToken,
      body: objectStreamResult.stream,
      mimeType: asset.mimeType,
      filename: asset.originalFilename ?? `${asset.mediaType.toLowerCase()}`,
      contentLength: objectStreamResult.contentLength ?? asset.fileSize,
    });
    const metaMediaId = uploadResult.mediaId;

    const uploadedAt = new Date();
    const expiresAt = new Date(uploadedAt.getTime() + MEDIA_CACHE_TTL_MS);
    await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
      await tx.mediaAssetMetaUpload.upsert({
        where: {
          tenantId_mediaAssetId_phoneNumberId: {
            tenantId: jobData.tenantId,
            mediaAssetId: asset.id,
            phoneNumberId: params.senderPhone.id,
          },
        },
        update: {
          metaMediaId,
          uploadedAt,
          expiresAt,
        },
        create: {
          tenantId: jobData.tenantId,
          mediaAssetId: asset.id,
          phoneNumberId: params.senderPhone.id,
          metaMediaId,
          uploadedAt,
          expiresAt,
        },
      });
    });

    logger.info(
      {
        messageId: params.messageId,
        tenantId: jobData.tenantId,
        mediaAssetId: asset.id,
        phoneNumberId: params.senderPhone.id,
        mediaCacheHit: false,
      },
      'Uploaded media to Meta Cloud API and cached Meta media ID',
    );
    return { metaMediaId, asset };
  }

  let acceptedResponse: { messageId: string } | null = null;
  try {
    if (isOutboundMediaMessageType(claimed.type)) {
      if (!sender.uploadMedia || !sender.sendMediaMessage) {
        throw new WorkerMetaSendError(
          'META_MEDIA_SENDER_UNSUPPORTED',
          'Worker Meta sender does not support media messaging',
          'PERMANENT',
        );
      }
      if (!claimed.mediaAssetId) {
        throw new WorkerMetaSendError(
          'MEDIA_ASSET_MISSING',
          'Outbound media message is missing mediaAssetId',
          'PERMANENT',
        );
      }

      const senderPhone = claimed.phoneNumber;
      if (!senderPhone) {
        throw new WorkerMetaSendError(
          'PHONE_NUMBER_MISSING',
          'Outbound media message is missing sender phone number',
          'PERMANENT',
        );
      }
      const { metaMediaId, asset } = await resolveOrUploadMetaMediaId({
        mediaAssetId: claimed.mediaAssetId,
        senderPhone,
        accessToken,
        messageId: claimed.id,
      });

      acceptedResponse = await sender.sendMediaMessage({
        phoneNumberId: senderPhone.metaPhoneNumberId,
        accessToken,
        to: recipientDigits,
        mediaType: claimed.type,
        metaMediaId,
        caption:
          claimed.caption ?? (typeof payload['caption'] === 'string' ? payload['caption'] : null),
        filename:
          asset.originalFilename ??
          (typeof payload['originalFilename'] === 'string' ? payload['originalFilename'] : null),
        replyToMetaMessageId: claimed.replyToMetaMessageId,
        bizOpaqueCallbackData: claimed.id,
      });
    } else if (claimed.type === MessageType.TEMPLATE) {
      let templateComponents: unknown[] | undefined = Array.isArray(payload['components'])
        ? [...(payload['components'] as unknown[])]
        : undefined;

      if (claimed.mediaAssetId) {
        const senderPhone = claimed.phoneNumber;
        if (!senderPhone) {
          throw new WorkerMetaSendError(
            'PHONE_NUMBER_MISSING',
            'Template media message is missing sender phone number',
            'PERMANENT',
          );
        }
        const { metaMediaId } = await resolveOrUploadMetaMediaId({
          mediaAssetId: claimed.mediaAssetId,
          senderPhone,
          accessToken,
          messageId: claimed.id,
          requiredMediaType: MediaType.IMAGE,
        });
        const existingComponents = templateComponents ?? [];
        const hasHeader = existingComponents.some(
          (c) =>
            typeof c === 'object' &&
            c !== null &&
            String((c as Record<string, unknown>)['type'] ?? '').toLowerCase() === 'header',
        );
        templateComponents = hasHeader
          ? existingComponents
          : [
              {
                type: 'header',
                parameters: [{ type: 'image', image: { id: metaMediaId } }],
              },
              ...existingComponents,
            ];
      }

      const rawCarouselMedia = Array.isArray(payload['carouselCardMediaAssetIds'])
        ? (payload['carouselCardMediaAssetIds'] as Array<Record<string, unknown>>)
        : [];
      if (rawCarouselMedia.length > 0) {
        const senderPhone = claimed.phoneNumber;
        if (!senderPhone) {
          throw new WorkerMetaSendError(
            'PHONE_NUMBER_MISSING',
            'Carousel template message is missing sender phone number',
            'PERMANENT',
          );
        }

        const existingComponents = templateComponents ? [...templateComponents] : [];
        const carouselIdx = existingComponents.findIndex(
          (c) =>
            typeof c === 'object' &&
            c !== null &&
            String((c as Record<string, unknown>)['type'] ?? '').toLowerCase() === 'carousel',
        );
        const existingCarousel =
          carouselIdx >= 0
            ? ({ ...(existingComponents[carouselIdx] as Record<string, unknown>) } as Record<
                string,
                unknown
              >)
            : ({ type: 'carousel', cards: [] } as Record<string, unknown>);
        const cardsList: Array<Record<string, unknown>> = Array.isArray(existingCarousel['cards'])
          ? [...(existingCarousel['cards'] as Array<Record<string, unknown>>)]
          : [];

        for (const item of rawCarouselMedia) {
          const cardIndex =
            typeof item?.['cardIndex'] === 'number' ? item['cardIndex'] : Number.NaN;
          const mediaAssetId =
            typeof item?.['mediaAssetId'] === 'string' ? item['mediaAssetId'] : '';
          if (!Number.isInteger(cardIndex) || cardIndex < 0 || !mediaAssetId) {
            continue;
          }

          const { metaMediaId } = await resolveOrUploadMetaMediaId({
            mediaAssetId,
            senderPhone,
            accessToken,
            messageId: claimed.id,
            requiredMediaType: MediaType.IMAGE,
          });

          const existingCardPos = cardsList.findIndex((c) => c['card_index'] === cardIndex);
          const cardObj: Record<string, unknown> =
            existingCardPos >= 0
              ? { ...cardsList[existingCardPos] }
              : { card_index: cardIndex, components: [] };
          const cardComps = Array.isArray(cardObj['components'])
            ? [...(cardObj['components'] as Array<Record<string, unknown>>)]
            : [];
          const hasCardHeader = cardComps.some(
            (cc) => String(cc?.['type'] ?? '').toLowerCase() === 'header',
          );
          if (!hasCardHeader) {
            cardComps.unshift({
              type: 'header',
              parameters: [{ type: 'image', image: { id: metaMediaId } }],
            });
          }
          cardObj['components'] = cardComps;

          if (existingCardPos >= 0) {
            cardsList[existingCardPos] = cardObj;
          } else {
            cardsList.push(cardObj);
          }
        }

        cardsList.sort((a, b) => Number(a['card_index'] ?? 0) - Number(b['card_index'] ?? 0));
        existingCarousel['cards'] = cardsList;
        if (carouselIdx >= 0) {
          existingComponents[carouselIdx] = existingCarousel;
        } else {
          existingComponents.push(existingCarousel);
        }
        templateComponents = existingComponents;
      }

      acceptedResponse = await sender.sendTemplateMessage({
        phoneNumberId: claimed.phoneNumber.metaPhoneNumberId,
        accessToken,
        to: recipientDigits,
        templateName: claimed.templateName ?? String(payload['templateName'] ?? ''),
        languageCode: claimed.templateLanguage ?? String(payload['languageCode'] ?? ''),
        components: templateComponents,
        replyToMetaMessageId: claimed.replyToMetaMessageId,
        bizOpaqueCallbackData: claimed.id,
      });
    } else {
      acceptedResponse = await sender.sendTextMessage({
        phoneNumberId: claimed.phoneNumber.metaPhoneNumberId,
        accessToken,
        to: recipientDigits,
        body: String(payload['body'] ?? ''),
        previewUrl: Boolean(payload['previewUrl']),
        replyToMetaMessageId: claimed.replyToMetaMessageId,
        bizOpaqueCallbackData: claimed.id,
      });
    }

    const response = acceptedResponse;
    const sentOutbox = await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
      const current = await tx.message.findUniqueOrThrow({
        where: { id: claimed.id },
        select: { status: true },
      });
      if (current.status !== MessageStatus.PROCESSING) {
        await tx.message.updateMany({
          where: { id: claimed.id, tenantId: jobData.tenantId, metaMessageId: null },
          data: { metaMessageId: response.messageId, processingStartedAt: null },
        });
        return [];
      }
      const updated = await tx.message.update({
        where: { id: claimed.id },
        data: {
          status: MessageStatus.SENT,
          metaMessageId: response.messageId,
          sentAt: new Date(),
          processingStartedAt: null,
          failureCode: null,
          failureMessage: null,
        },
        select: {
          id: true,
          conversationId: true,
          status: true,
          sentAt: true,
          updatedAt: true,
          metaMessageId: true,
        },
      });
      await tx.messageEvent.create({
        data: {
          tenantId: jobData.tenantId,
          messageId: claimed.id,
          previousStatus: MessageStatus.PROCESSING,
          eventType: MessageStatus.SENT,
          source: 'meta_api',
          providerEventId: `${response.messageId}:accepted`,
        },
      });
      await syncCampaignRecipientFromMessageOutcome(
        tx,
        jobData.tenantId,
        claimed.id,
        MessageStatus.SENT,
        {
          timestamp: updated.sentAt ?? new Date(),
          errorCode: null,
          failureMessage: null,
        },
      );
      return [
        await tx.outboxEvent.create({
          data: buildWorkerOutboxCreateInput(
            jobData.tenantId,
            'message.status.updated',
            updated.id,
            {
              conversationId: updated.conversationId,
              messageId: updated.id,
              status: updated.status,
              updatedAt: (updated.updatedAt ?? updated.sentAt ?? new Date()).toISOString(),
              sentAt: updated.sentAt?.toISOString() ?? null,
              metaMessageId: updated.metaMessageId,
            },
          ),
        }),
      ];
    });
    if (realtimePublisher && sentOutbox.length > 0) {
      await realtimePublisher.publishOutboxEvents(jobData.tenantId, sentOutbox);
    }

    logger.info(
      {
        messageId: claimed.id,
        tenantId: jobData.tenantId,
        type: claimed.type,
        attemptCount: claimed.attemptCount,
      },
      'Dispatched outbound WhatsApp message to Meta Cloud API',
    );

    return { outcome: 'sent' };
  } catch (err) {
    if (acceptedResponse !== null) {
      await markAmbiguousOutcome(
        db,
        jobData.tenantId,
        claimed.id,
        'META_ACCEPT_PERSIST_FAILED',
        'Meta accepted the message, but persisting the provider message ID failed; delivery state is unknown',
        realtimePublisher,
      );
      throw new UnrecoverableError(
        'Meta accepted the message, but persisting the provider message ID failed',
      );
    }

    const sendErr = err instanceof WorkerMetaSendError ? err : null;

    // Ambiguous timeout or post-dispatch network reset: mark UNKNOWN and DO NOT resend
    if (sendErr?.category === 'AMBIGUOUS_TIMEOUT' || sendErr?.category === 'AMBIGUOUS_NETWORK') {
      await markAmbiguousOutcome(
        db,
        jobData.tenantId,
        claimed.id,
        sendErr.code,
        sendErr.message,
        realtimePublisher,
      );
      throw new UnrecoverableError(sendErr.message);
    }

    if (sendErr?.category === 'PERMANENT' || claimed.attemptCount >= maxAttempts) {
      await markPermanentFailure(
        db,
        jobData.tenantId,
        claimed.id,
        sendErr?.providerCode ?? sendErr?.code ?? 'META_SEND_FAILED',
        sanitizeFailureMessage(sendErr?.message ?? 'Permanent outbound send failure'),
        realtimePublisher,
      );
      throw new UnrecoverableError(sendErr?.message ?? 'Permanent outbound send failure');
    }

    // Transient / rate-limited failure -> reset to QUEUED for bounded BullMQ retry
    const failureCode = sendErr?.providerCode ?? sendErr?.code ?? 'TRANSIENT_SEND_ERROR';
    const failureMessage = sanitizeFailureMessage(
      err instanceof Error ? err.message : 'Transient send error',
    );

    await runWithWorkerTenantContext(db, jobData.tenantId, async (tx) => {
      await tx.message.update({
        where: { id: claimed.id },
        data: {
          status: MessageStatus.QUEUED,
          processingStartedAt: null,
          failureCode,
          failureMessage,
        },
      });
      await tx.messageEvent.create({
        data: {
          tenantId: jobData.tenantId,
          messageId: claimed.id,
          previousStatus: MessageStatus.PROCESSING,
          eventType: MessageStatus.QUEUED,
          source: 'worker_retry',
        },
      });
    });

    logger.warn(
      {
        messageId: claimed.id,
        tenantId: jobData.tenantId,
        attemptCount: claimed.attemptCount,
        failureCode,
      },
      'Transient outbound send failure; scheduled for retry',
    );

    throw err;
  }
}

async function markAmbiguousOutcome(
  db: DatabaseService,
  tenantId: string,
  messageId: string,
  failureCode: string,
  failureMessage: string,
  realtimePublisher?: WorkerRealtimePublisher,
): Promise<void> {
  const events: WorkerOutboxRecord[] = await runWithWorkerTenantContext(
    db,
    tenantId,
    async (tx) => {
      const updated = await tx.message.update({
        where: { id: messageId },
        data: {
          status: MessageStatus.UNKNOWN,
          failedAt: null,
          processingStartedAt: null,
          failureCode: failureCode.slice(0, 64),
          failureMessage: sanitizeFailureMessage(failureMessage),
        },
        select: {
          id: true,
          conversationId: true,
          status: true,
          failureCode: true,
          failureMessage: true,
        },
      });
      await tx.messageEvent.create({
        data: {
          tenantId,
          messageId,
          previousStatus: MessageStatus.PROCESSING,
          eventType: MessageStatus.UNKNOWN,
          source: 'worker_ambiguous',
        },
      });
      await syncCampaignRecipientFromMessageOutcome(
        tx,
        tenantId,
        messageId,
        MessageStatus.UNKNOWN,
        {
          errorCode: failureCode.slice(0, 64),
          failureMessage: sanitizeFailureMessage(failureMessage),
        },
      );
      return [
        await tx.outboxEvent.create({
          data: buildWorkerOutboxCreateInput(tenantId, 'message.status.updated', updated.id, {
            conversationId: updated.conversationId,
            messageId: updated.id,
            status: updated.status,
            updatedAt: new Date().toISOString(),
            failureCode: updated.failureCode,
            failureMessage: updated.failureMessage,
          }),
        }),
      ];
    },
  );
  if (realtimePublisher) {
    await realtimePublisher.publishOutboxEvents(tenantId, events);
  }
}

async function markPermanentFailure(
  db: DatabaseService,
  tenantId: string,
  messageId: string,
  failureCode: string,
  failureMessage: string,
  realtimePublisher?: WorkerRealtimePublisher,
): Promise<void> {
  const events: WorkerOutboxRecord[] = await runWithWorkerTenantContext(
    db,
    tenantId,
    async (tx) => {
      const updated = await tx.message.update({
        where: { id: messageId },
        data: {
          status: MessageStatus.FAILED,
          failedAt: new Date(),
          processingStartedAt: null,
          failureCode: failureCode.slice(0, 64),
          failureMessage: sanitizeFailureMessage(failureMessage),
        },
        select: {
          id: true,
          conversationId: true,
          status: true,
          failedAt: true,
          failureCode: true,
          failureMessage: true,
        },
      });
      await tx.messageEvent.create({
        data: {
          tenantId,
          messageId,
          previousStatus: MessageStatus.PROCESSING,
          eventType: MessageStatus.FAILED,
          source: 'worker_failure',
        },
      });
      await syncCampaignRecipientFromMessageOutcome(tx, tenantId, messageId, MessageStatus.FAILED, {
        timestamp: updated.failedAt ?? new Date(),
        errorCode: failureCode.slice(0, 64),
        failureMessage: sanitizeFailureMessage(failureMessage),
      });
      return [
        await tx.outboxEvent.create({
          data: buildWorkerOutboxCreateInput(tenantId, 'message.status.updated', updated.id, {
            conversationId: updated.conversationId,
            messageId: updated.id,
            status: updated.status,
            updatedAt: (updated.failedAt ?? new Date()).toISOString(),
            failedAt: updated.failedAt?.toISOString() ?? null,
            failureCode: updated.failureCode,
            failureMessage: updated.failureMessage,
          }),
        }),
      ];
    },
  );
  if (realtimePublisher) {
    await realtimePublisher.publishOutboxEvents(tenantId, events);
  }
}

export function registerOutboundMessageWorker(
  connection: ConnectionOptions,
  db: DatabaseService,
  sender: WorkerMetaSender,
  config: OutboundWorkerConfig,
  concurrency: number,
  logger: WorkerLogger,
  rateLimiter?: TenantRateLimiter,
  realtimePublisher?: WorkerRealtimePublisher,
): Worker<OutboundMessageJobPayload> {
  const worker = new Worker<OutboundMessageJobPayload>(
    QUEUE_NAMES.OUTBOUND_MESSAGES,
    async (job, token) => {
      const maxAttempts = typeof job.opts.attempts === 'number' ? job.opts.attempts : 5;
      try {
        await processOutboundMessageJob(
          db,
          job.data,
          sender,
          { ...config, maxAttempts },
          logger,
          rateLimiter,
          realtimePublisher,
        );
      } catch (err) {
        if (err instanceof RateLimitDeferredError && token) {
          await job.moveToDelayed(Date.now() + err.delayMs, token);
          throw new DelayedError();
        }
        throw err;
      }
    },
    {
      connection,
      concurrency,
      settings: {
        backoffStrategy: (attemptsMade: number) => {
          const base = Math.min(2_000 * Math.pow(2, Math.max(0, attemptsMade - 1)), 60_000);
          const jitter = Math.floor(Math.random() * 500);
          return base + jitter;
        },
      },
    },
  );

  worker.on('error', (err) => {
    logger.error({ err, queue: QUEUE_NAMES.OUTBOUND_MESSAGES }, 'Outbound message worker error');
  });

  return worker;
}
