import { randomUUID } from 'node:crypto';
import {
  CampaignExclusionReason,
  CampaignMaterializationStatus,
  CampaignRecipientStatus,
  CampaignStatus,
  CampaignType,
  ConsentStatus,
  type DatabaseService,
  MediaProcessingStatus,
  MediaScanStatus,
  MediaType,
  type Prisma,
  TemplateStatus,
} from '@whatsapp-saas/database';
import type {
  CampaignAudienceExclusionDto,
  CampaignAudiencePreviewDto,
  CampaignAudienceStatusDto,
  CampaignAudienceSummaryDto,
  CampaignDto,
  CampaignExclusionReasonDto,
  CampaignMaterializationStatusDto,
  CampaignRecipientDto,
  CampaignRecipientSnapshotV1,
  CampaignRecipientStatusDto,
  CampaignStatsDto,
  CampaignStatusDto,
  CampaignTypeDto,
  CursorPaginatedResultDto,
} from '@whatsapp-saas/shared-types';
import {
  AppError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from '../../common/errors/app-error.js';
import type {
  AudienceSelectionDto,
  CreateCampaignDto,
  ListCampaignExclusionsQueryDto,
  ListCampaignRecipientsQueryDto,
  ListCampaignsQueryDto,
  UpdateCampaignDto,
} from './campaigns.schema.js';
import {
  CONSENT_RECORD_ORDER_BY,
  MARKETING_CONSENT_PURPOSES,
  resolveEffectiveMarketingConsent,
} from '@whatsapp-saas/shared-utils';

const CAMPAIGN_INCLUDE = {
  template: {
    select: { id: true, name: true, language: true, status: true },
  },
} as const;

type CampaignRow = Prisma.CampaignGetPayload<{
  include: typeof CAMPAIGN_INCLUDE;
}>;

type CampaignRecipientRow = Prisma.CampaignRecipientGetPayload<{
  include: {
    contact: { select: { id: true; name: true; phoneE164: true; consentStatus: true } };
  };
}>;

// Internal worker/scheduler lifecycle transitions (Phase 10.2+)
export const INTERNAL_CAMPAIGN_STATUS_TRANSITIONS: Record<string, Set<string>> = {
  DRAFT: new Set(['DRAFT', 'SCHEDULED', 'CANCELLED']),
  SCHEDULED: new Set(['SCHEDULED', 'QUEUED', 'CANCELLED']),
  QUEUED: new Set(['QUEUED', 'RUNNING', 'CANCELLED', 'FAILED']),
  RUNNING: new Set(['RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED', 'FAILED']),
  PAUSED: new Set(['PAUSED', 'RUNNING', 'CANCELLED']),
  COMPLETED: new Set(['COMPLETED']),
  CANCELLED: new Set(['CANCELLED']),
  CANCELED: new Set(['CANCELED', 'CANCELLED']),
  FAILED: new Set(['FAILED']),
};

// Public PATCH /api/v1/campaigns/:campaignId transitions allowed in Phase 10.1
const PUBLIC_CAMPAIGN_STATUS_TRANSITIONS: Record<string, Set<string>> = {
  DRAFT: new Set(['DRAFT', 'SCHEDULED', 'CANCELLED']),
  SCHEDULED: new Set(['SCHEDULED', 'CANCELLED']),
  QUEUED: new Set(['CANCELLED']),
  RUNNING: new Set(['CANCELLED']),
};

function toRecord(json: Prisma.JsonValue): Record<string, unknown> {
  if (typeof json === 'object' && json !== null && !Array.isArray(json)) {
    return json as Record<string, unknown>;
  }
  return {};
}

function normalizeCampaignStatus(status: CampaignStatus): CampaignStatusDto {
  // Normalize deprecated legacy CANCELED enum value to canonical CANCELLED
  return (status === CampaignStatus.CANCELED ? 'CANCELLED' : status) as CampaignStatusDto;
}

function toAudienceSummary(json: Prisma.JsonValue): CampaignAudienceSummaryDto | null {
  const rec = toRecord(json);
  if (typeof rec['selectedCount'] !== 'number') {
    return null;
  }
  return rec as unknown as CampaignAudienceSummaryDto;
}

function toCampaignDto(row: CampaignRow): CampaignDto {
  return {
    id: row.id,
    tenantId: row.tenantId,
    name: row.name,
    description: row.description,
    status: normalizeCampaignStatus(row.status),
    campaignType: row.campaignType as CampaignTypeDto,
    templateId: row.templateId,
    templateName: row.template?.name ?? null,
    templateLanguage: row.template?.language ?? null,
    config: toRecord(row.configJson),
    materializationStatus: row.materializationStatus as CampaignMaterializationStatusDto,
    materializedAt: row.materializedAt ? row.materializedAt.toISOString() : null,
    audienceSummary: toAudienceSummary(row.audienceSummaryJson),
    scheduledAt: row.scheduledAt ? row.scheduledAt.toISOString() : null,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
    dispatchGeneration: row.dispatchGeneration,
    dispatchPreparedAt: row.dispatchPreparedAt ? row.dispatchPreparedAt.toISOString() : null,
    dispatchError: row.dispatchError,
    createdByUserId: row.createdByUserId,
    updatedByUserId: row.updatedByUserId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toRecipientDto(row: CampaignRecipientRow): CampaignRecipientDto {
  return {
    id: row.id,
    tenantId: row.tenantId,
    campaignId: row.campaignId,
    contactId: row.contactId,
    status: row.status as CampaignRecipientStatusDto,
    snapshotVersion: row.snapshotVersion,
    snapshot: toRecord(row.snapshotJson),
    liveContact: {
      name: row.contact.name,
      phoneE164: row.contact.phoneE164,
      consentStatus: row.contact.consentStatus,
    },
    messageId: row.messageId,
    errorCode: row.errorCode,
    failureMessage: row.failureMessage,
    queuedAt: row.queuedAt ? row.queuedAt.toISOString() : null,
    sentAt: row.sentAt ? row.sentAt.toISOString() : null,
    deliveredAt: row.deliveredAt ? row.deliveredAt.toISOString() : null,
    readAt: row.readAt ? row.readAt.toISOString() : null,
    failedAt: row.failedAt ? row.failedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const ALL_RECIPIENT_STATUSES: CampaignRecipientStatusDto[] = [
  'PENDING',
  'QUEUED',
  'PROCESSING',
  'SENT',
  'DELIVERED',
  'READ',
  'FAILED',
  'SKIPPED',
  'UNKNOWN',
  'CANCELLED',
];

export interface MaterializeExecutionHooks {
  leaseDurationMs?: number;
  onBeforeFirstBatch?: () => Promise<void> | void;
  onBetweenRecipientAndExclusion?: (batchNumber: number) => Promise<void> | void;
  onAfterBatchCommit?: (batchNumber: number) => Promise<void> | void;
}

export class CampaignsRepository {
  constructor(private readonly db: DatabaseService) {}

  private async validateTemplateForTenant(
    tx: Prisma.TransactionClient,
    tenantId: string,
    templateId: string,
    requireApproved: boolean,
  ): Promise<void> {
    const tpl = await tx.messageTemplate.findFirst({
      where: { id: templateId, tenantId },
      select: { id: true, status: true },
    });
    if (!tpl) {
      throw new NotFoundError('Template not found in this workspace');
    }
    if (requireApproved && tpl.status !== TemplateStatus.APPROVED) {
      throw new ValidationError('Only APPROVED WhatsApp templates can be scheduled for campaigns');
    }
  }

  async createCampaign(
    tenantId: string,
    actorUserId: string,
    dto: CreateCampaignDto,
    ip?: string,
  ): Promise<CampaignDto> {
    return this.db.withTenantAndUserContext(tenantId, actorUserId, async (tx) => {
      if (dto.templateId) {
        await this.validateTemplateForTenant(tx, tenantId, dto.templateId, false);
      }
      if (dto.config && dto.config['headerMediaAssetId'] !== undefined) {
        await this.validateHeaderMediaAssetForTenant(
          tx,
          tenantId,
          dto.config['headerMediaAssetId'],
        );
      }

      const scheduledAt = dto.scheduledAt ? new Date(dto.scheduledAt) : null;
      if (scheduledAt && scheduledAt <= new Date()) {
        throw new ValidationError('scheduledAt must be a future timestamp');
      }
      const created = await tx.campaign.create({
        data: {
          tenantId,
          name: dto.name,
          description: dto.description ?? null,
          status: CampaignStatus.DRAFT,
          campaignType: dto.campaignType as CampaignType,
          templateId: dto.templateId ?? null,
          configJson: (dto.config ?? {}) as Prisma.InputJsonValue,
          scheduledAt,
          createdByUserId: actorUserId,
          updatedByUserId: actorUserId,
        },
        include: CAMPAIGN_INCLUDE,
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          action: 'campaign.created',
          resourceType: 'campaign',
          resourceId: created.id,
          ip: ip ?? null,
          metadataJson: {
            name: created.name,
            status: created.status,
            campaignType: created.campaignType,
          },
        },
      });

      return toCampaignDto(created);
    });
  }

  async listCampaigns(
    tenantId: string,
    query: ListCampaignsQueryDto,
  ): Promise<CursorPaginatedResultDto<CampaignDto>> {
    return this.db.withTenantContext(tenantId, async (tx) => {
      const where: Prisma.CampaignWhereInput = { tenantId };
      if (query.status !== 'ALL') {
        if (query.status === 'CANCELLED') {
          where.status = { in: [CampaignStatus.CANCELLED, CampaignStatus.CANCELED] };
        } else {
          where.status = query.status as CampaignStatus;
        }
      }
      if (query.search) {
        where.OR = [
          { name: { contains: query.search, mode: 'insensitive' } },
          { description: { contains: query.search, mode: 'insensitive' } },
        ];
      }

      const rows = await tx.campaign.findMany({
        where,
        include: CAMPAIGN_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: query.limit + 1,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      });

      const hasMore = rows.length > query.limit;
      const sliced = hasMore ? rows.slice(0, query.limit) : rows;
      return {
        items: sliced.map(toCampaignDto),
        nextCursor: hasMore && sliced.length > 0 ? sliced[sliced.length - 1]!.id : null,
        hasMore,
      };
    });
  }

  async getCampaignById(tenantId: string, campaignId: string): Promise<CampaignDto> {
    return this.db.withTenantContext(tenantId, async (tx) => {
      const row = await tx.campaign.findFirst({
        where: { id: campaignId, tenantId },
        include: CAMPAIGN_INCLUDE,
      });
      if (!row) {
        throw new NotFoundError('Campaign not found');
      }
      return toCampaignDto(row);
    });
  }

  async updateCampaign(
    tenantId: string,
    actorUserId: string,
    campaignId: string,
    dto: UpdateCampaignDto,
    ip?: string,
  ): Promise<CampaignDto> {
    return this.db.withTenantAndUserContext(tenantId, actorUserId, async (tx) => {
      // Lock the campaign row within the tenant RLS context to serialize concurrent transitions
      await tx.$queryRaw`
        SELECT id FROM campaigns
        WHERE id = ${campaignId}::uuid AND tenant_id = ${tenantId}::uuid
        FOR UPDATE
      `;

      const existing = await tx.campaign.findFirst({
        where: { id: campaignId, tenantId },
      });
      if (!existing) {
        throw new NotFoundError('Campaign not found');
      }

      const hasContentEdits =
        dto.name !== undefined ||
        dto.description !== undefined ||
        dto.campaignType !== undefined ||
        dto.templateId !== undefined ||
        dto.scheduledAt !== undefined ||
        dto.config !== undefined;

      if (hasContentEdits && existing.status !== CampaignStatus.DRAFT) {
        throw new ConflictError('Only DRAFT campaigns can be edited');
      }

      if (
        dto.config !== undefined &&
        existing.materializationStatus !== CampaignMaterializationStatus.NOT_STARTED
      ) {
        throw new ConflictError(
          'Cannot modify campaign configuration after audience materialization has started',
        );
      }

      const now = new Date();
      const nextStatus = (dto.status ?? existing.status) as CampaignStatus;
      if (dto.status !== undefined) {
        const allowedPublic =
          PUBLIC_CAMPAIGN_STATUS_TRANSITIONS[existing.status] ?? new Set<string>();
        if (!allowedPublic.has(nextStatus)) {
          throw new ValidationError(
            `Invalid campaign status transition from ${normalizeCampaignStatus(existing.status)} to ${nextStatus}`,
          );
        }
      }

      const nextTemplateId = dto.templateId !== undefined ? dto.templateId : existing.templateId;
      const nextScheduledAt =
        dto.scheduledAt !== undefined
          ? dto.scheduledAt
            ? new Date(dto.scheduledAt)
            : null
          : existing.scheduledAt;

      if (dto.scheduledAt !== undefined && nextScheduledAt !== null && nextScheduledAt <= now) {
        throw new ValidationError('scheduledAt must be a future timestamp');
      }

      const nextConfigJson =
        dto.config !== undefined ? (dto.config as Prisma.InputJsonValue) : existing.configJson;

      if (dto.config !== undefined && dto.config['headerMediaAssetId'] !== undefined) {
        await this.validateHeaderMediaAssetForTenant(
          tx,
          tenantId,
          dto.config['headerMediaAssetId'],
        );
      }

      if (nextStatus === CampaignStatus.SCHEDULED) {
        if (!nextTemplateId) {
          throw new ValidationError('A templateId is required before scheduling a campaign');
        }
        if (!nextScheduledAt || nextScheduledAt <= now) {
          throw new ValidationError(
            'scheduledAt must be a future timestamp to schedule a campaign',
          );
        }
        await this.validateTemplateForTenant(tx, tenantId, nextTemplateId, true);
        const tpl = await tx.messageTemplate.findFirst({
          where: { id: nextTemplateId, tenantId },
          select: { componentsJson: true },
        });
        if (tpl) {
          await this.validateTemplateCompatibilityForDispatch(
            tx,
            tenantId,
            tpl.componentsJson,
            nextConfigJson as Prisma.JsonValue,
          );
        }
      } else if (dto.templateId) {
        await this.validateTemplateForTenant(tx, tenantId, dto.templateId, false);
      }

      const conditionalUpdate = await tx.campaign.updateMany({
        where: { id: existing.id, tenantId, status: existing.status },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.description !== undefined ? { description: dto.description } : {}),
          ...(dto.campaignType !== undefined
            ? { campaignType: dto.campaignType as CampaignType }
            : {}),
          ...(dto.templateId !== undefined ? { templateId: dto.templateId } : {}),
          ...(dto.config !== undefined ? { configJson: dto.config as Prisma.InputJsonValue } : {}),
          ...(dto.scheduledAt !== undefined ? { scheduledAt: nextScheduledAt } : {}),
          status: nextStatus,
          ...(nextStatus === CampaignStatus.CANCELLED
            ? {
                ...(existing.cancelledAt ? {} : { cancelledAt: now }),
                dispatchOwnerId: null,
                dispatchLeaseExpiresAt: null,
              }
            : {}),
          updatedByUserId: actorUserId,
        },
      });
      if (conditionalUpdate.count !== 1) {
        throw new ConflictError('Campaign status changed concurrently; retry request');
      }

      if (nextStatus === CampaignStatus.CANCELLED) {
        await tx.campaignRecipient.updateMany({
          where: {
            tenantId,
            campaignId: existing.id,
            status: { in: [CampaignRecipientStatus.PENDING, CampaignRecipientStatus.QUEUED] },
            messageId: null,
          },
          data: {
            status: CampaignRecipientStatus.CANCELLED,
            errorCode: 'CAMPAIGN_CANCELLED',
            failureMessage: 'Campaign was cancelled by user',
          },
        });
      }

      const updated = await tx.campaign.findUniqueOrThrow({
        where: { id: existing.id },
        include: CAMPAIGN_INCLUDE,
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          action: 'campaign.updated',
          resourceType: 'campaign',
          resourceId: updated.id,
          ip: ip ?? null,
          metadataJson: {
            previousStatus: existing.status,
            status: updated.status,
          },
        },
      });

      return toCampaignDto(updated);
    });
  }

  async deleteCampaign(
    tenantId: string,
    actorUserId: string,
    campaignId: string,
    ip?: string,
  ): Promise<{ deleted: true; id: string }> {
    return this.db.withTenantAndUserContext(tenantId, actorUserId, async (tx) => {
      const existing = await tx.campaign.findFirst({
        where: { id: campaignId, tenantId },
        include: { _count: { select: { recipients: true, exclusions: true } } },
      });
      if (!existing) {
        throw new NotFoundError('Campaign not found');
      }

      if (existing.status !== CampaignStatus.DRAFT) {
        throw new ConflictError('Only DRAFT campaigns can be deleted');
      }

      if (
        existing._count.recipients > 0 ||
        existing._count.exclusions > 0 ||
        existing.materializationStatus !== CampaignMaterializationStatus.NOT_STARTED
      ) {
        throw new ConflictError(
          'Campaigns with materialized audience or history cannot be deleted',
        );
      }

      await tx.campaign.delete({ where: { id: existing.id } });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          action: 'campaign.deleted',
          resourceType: 'campaign',
          resourceId: existing.id,
          ip: ip ?? null,
          metadataJson: { name: existing.name },
        },
      });

      return { deleted: true, id: existing.id };
    });
  }

  async listCampaignRecipients(
    tenantId: string,
    campaignId: string,
    query: ListCampaignRecipientsQueryDto,
  ): Promise<CursorPaginatedResultDto<CampaignRecipientDto>> {
    return this.db.withTenantContext(tenantId, async (tx) => {
      const campaign = await tx.campaign.findFirst({
        where: { id: campaignId, tenantId },
        select: { id: true },
      });
      if (!campaign) {
        throw new NotFoundError('Campaign not found');
      }

      const where: Prisma.CampaignRecipientWhereInput = { tenantId, campaignId };
      if (query.status !== 'ALL') {
        where.status = query.status as CampaignRecipientStatus;
      }

      const rows = await tx.campaignRecipient.findMany({
        where,
        include: {
          contact: {
            select: { id: true, name: true, phoneE164: true, consentStatus: true },
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: query.limit + 1,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      });

      const hasMore = rows.length > query.limit;
      const sliced = hasMore ? rows.slice(0, query.limit) : rows;
      return {
        items: sliced.map(toRecipientDto),
        nextCursor: hasMore && sliced.length > 0 ? sliced[sliced.length - 1]!.id : null,
        hasMore,
      };
    });
  }

  async getCampaignStats(tenantId: string, campaignId: string): Promise<CampaignStatsDto> {
    return this.db.withTenantContext(tenantId, async (tx) => {
      const campaign = await tx.campaign.findFirst({
        where: { id: campaignId, tenantId },
        select: { id: true },
      });
      if (!campaign) {
        throw new NotFoundError('Campaign not found');
      }

      const grouped = await tx.campaignRecipient.groupBy({
        by: ['status'],
        where: { tenantId, campaignId },
        _count: { _all: true },
      });

      const byStatus = Object.fromEntries(ALL_RECIPIENT_STATUSES.map((st) => [st, 0])) as Record<
        CampaignRecipientStatusDto,
        number
      >;

      let totalRecipients = 0;
      for (const row of grouped) {
        const key = row.status as CampaignRecipientStatusDto;
        const count = row._count._all;
        byStatus[key] = count;
        totalRecipients += count;
      }

      return {
        campaignId,
        totalRecipients,
        byStatus,
      };
    });
  }

  private async validateGroupsForTenant(
    tx: Prisma.TransactionClient,
    tenantId: string,
    groupIds: string[],
  ): Promise<string[]> {
    const uniqueGroupIds = Array.from(new Set(groupIds)).sort();
    const groups = await tx.contactGroup.findMany({
      where: { tenantId, id: { in: uniqueGroupIds }, archivedAt: null },
      select: { id: true },
    });
    if (groups.length !== uniqueGroupIds.length) {
      throw new NotFoundError('One or more selected contact groups were not found');
    }
    return uniqueGroupIds;
  }

  private buildAudienceContactFilter(
    tenantId: string,
    uniqueGroupIds: string[],
    filters?: AudienceSelectionDto['filters'],
  ): Prisma.ContactWhereInput {
    const where: Prisma.ContactWhereInput = {
      tenantId,
      groupMemberships: {
        some: {
          tenantId,
          groupId: { in: uniqueGroupIds },
        },
      },
    };
    if (filters?.consentStatus) {
      where.consentStatus = filters.consentStatus as ConsentStatus;
    }
    if (filters?.source) {
      where.source = filters.source;
    }
    if (filters?.search) {
      where.OR = [
        { name: { contains: filters.search, mode: 'insensitive' } },
        { phoneE164: { contains: filters.search, mode: 'insensitive' } },
      ];
    }
    return where;
  }

  private resolveEffectiveMarketingConsent(
    contactConsentStatus: ConsentStatus,
    consentRecords: Array<{ purpose: string; status: ConsentStatus }>,
  ): ConsentStatus {
    return resolveEffectiveMarketingConsent(contactConsentStatus, consentRecords);
  }

  private classifyContactEligibility(contact: {
    deletedAt: Date | null;
    phoneE164: string;
    consentStatus: ConsentStatus;
    consentRecords: Array<{ purpose: string; status: ConsentStatus }>;
  }):
    | { eligible: true; effectiveConsentStatus: ConsentStatus }
    | {
        eligible: false;
        reason: CampaignExclusionReason;
        detail: string;
        effectiveConsentStatus: ConsentStatus;
      } {
    const effectiveConsentStatus = this.resolveEffectiveMarketingConsent(
      contact.consentStatus,
      contact.consentRecords,
    );
    if (contact.deletedAt !== null) {
      return {
        eligible: false,
        reason: CampaignExclusionReason.ARCHIVED_CONTACT,
        detail: 'Contact is archived',
        effectiveConsentStatus,
      };
    }
    if (!/^\+[1-9]\d{7,14}$/.test(contact.phoneE164)) {
      return {
        eligible: false,
        reason: CampaignExclusionReason.INVALID_PHONE,
        detail: 'Contact phone number is not valid E.164',
        effectiveConsentStatus,
      };
    }
    if (effectiveConsentStatus === ConsentStatus.OPTED_OUT) {
      return {
        eligible: false,
        reason: CampaignExclusionReason.CONSENT_OPTED_OUT,
        detail: 'Contact has opted out of marketing messages',
        effectiveConsentStatus,
      };
    }
    if (effectiveConsentStatus !== ConsentStatus.OPTED_IN) {
      return {
        eligible: false,
        reason: CampaignExclusionReason.CONSENT_UNKNOWN,
        detail: 'Contact lacks explicit marketing opt-in',
        effectiveConsentStatus,
      };
    }
    return { eligible: true, effectiveConsentStatus };
  }

  private buildSnapshot(
    contact: {
      id: string;
      phoneE164: string;
      name: string | null;
      attributesJson: Prisma.JsonValue;
    },
    effectiveConsentStatus: ConsentStatus,
    sourceGroupIds: string[],
    capturedAtIso: string,
  ): CampaignRecipientSnapshotV1 {
    return {
      version: 1,
      contactId: contact.id,
      phoneE164: contact.phoneE164,
      displayName: contact.name,
      attributes: toRecord(contact.attributesJson),
      sourceGroupIds,
      consentStatusAtSnapshot: effectiveConsentStatus,
      capturedAt: capturedAtIso,
    };
  }

  private emptyExclusionsByReason(): Record<CampaignExclusionReasonDto, number> {
    return {
      INVALID_PHONE: 0,
      ARCHIVED_CONTACT: 0,
      CONSENT_OPTED_OUT: 0,
      CONSENT_UNKNOWN: 0,
    };
  }

  async previewAudience(
    tenantId: string,
    campaignId: string,
    dto: AudienceSelectionDto,
  ): Promise<CampaignAudiencePreviewDto> {
    return this.db.withTenantContext(tenantId, async (tx) => {
      const campaign = await tx.campaign.findFirst({
        where: { id: campaignId, tenantId },
        select: { id: true },
      });
      if (!campaign) {
        throw new NotFoundError('Campaign not found');
      }

      const uniqueGroupIds = await this.validateGroupsForTenant(tx, tenantId, dto.groupIds);
      const contactWhere = this.buildAudienceContactFilter(tenantId, uniqueGroupIds, dto.filters);

      const selectedCount = await tx.contactGroupMember.count({
        where: {
          tenantId,
          groupId: { in: uniqueGroupIds },
          contact: contactWhere,
        },
      });

      const exclusionsByReason = this.emptyExclusionsByReason();
      let deduplicatedCount = 0;
      let eligibleCount = 0;
      let excludedCount = 0;
      let batchCount = 0;
      let cursorId: string | undefined;

      while (true) {
        const batch = await tx.contact.findMany({
          where: cursorId ? { AND: [contactWhere, { id: { gt: cursorId } }] } : contactWhere,
          select: {
            id: true,
            phoneE164: true,
            consentStatus: true,
            deletedAt: true,
            consentRecords: {
              where: { purpose: { in: [...MARKETING_CONSENT_PURPOSES] } },
              orderBy: CONSENT_RECORD_ORDER_BY,
              take: 1,
              select: { purpose: true, status: true },
            },
          },
          orderBy: { id: 'asc' },
          take: dto.batchSize,
        });
        if (batch.length === 0) break;
        batchCount += 1;

        for (const c of batch) {
          deduplicatedCount += 1;
          const decision = this.classifyContactEligibility(c);
          if (decision.eligible) {
            eligibleCount += 1;
          } else {
            excludedCount += 1;
            exclusionsByReason[decision.reason as CampaignExclusionReasonDto] += 1;
          }
        }

        cursorId = batch[batch.length - 1]!.id;
        if (batch.length < dto.batchSize) break;
      }

      return {
        campaignId,
        groupIds: uniqueGroupIds,
        selectedCount,
        deduplicatedCount,
        duplicateCount: Math.max(0, selectedCount - deduplicatedCount),
        eligibleCount,
        excludedCount,
        materializedCount: 0,
        batchCount,
        exclusionsByReason,
      };
    });
  }

  private areAudienceSelectionsEqual(
    existingConfig: Record<string, unknown>,
    uniqueGroupIds: string[],
    normalizedFilters: {
      consentStatus: string | null;
      search: string | null;
      source: string | null;
    },
  ): boolean {
    const existingAudience = existingConfig['audience'] as
      { groupIds?: unknown; filters?: Record<string, unknown> } | undefined;
    if (!existingAudience || !Array.isArray(existingAudience.groupIds)) {
      return false;
    }
    const existingGroupIds = [...existingAudience.groupIds].map(String).sort();
    const existingFilters = existingAudience.filters ?? {};
    const sameGroups =
      existingGroupIds.length === uniqueGroupIds.length &&
      existingGroupIds.every((id, idx) => id === uniqueGroupIds[idx]);
    const sameFilters =
      (existingFilters['consentStatus'] ?? null) === normalizedFilters.consentStatus &&
      (existingFilters['search'] ?? null) === normalizedFilters.search &&
      (existingFilters['source'] ?? null) === normalizedFilters.source;
    return sameGroups && sameFilters;
  }

  async materializeAudience(
    tenantId: string,
    actorUserId: string,
    campaignId: string,
    dto: AudienceSelectionDto,
    ip?: string,
    hooks?: MaterializeExecutionHooks,
  ): Promise<{
    campaign: CampaignDto;
    summary: CampaignAudienceSummaryDto;
    alreadyMaterialized: boolean;
  }> {
    const leaseDurationMs = hooks?.leaseDurationMs ?? 30_000;
    const ownerId = randomUUID();
    const normalizedFilters = {
      consentStatus: dto.filters?.consentStatus ?? null,
      search: dto.filters?.search ?? null,
      source: dto.filters?.source ?? null,
    };

    const acquired = await this.db.withTenantAndUserContext(tenantId, actorUserId, async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM campaigns
        WHERE id = ${campaignId}::uuid AND tenant_id = ${tenantId}::uuid
        FOR UPDATE
      `;

      const existing = await tx.campaign.findFirst({
        where: { id: campaignId, tenantId },
        include: CAMPAIGN_INCLUDE,
      });
      if (!existing) {
        throw new NotFoundError('Campaign not found');
      }
      if (existing.status !== CampaignStatus.DRAFT) {
        throw new ConflictError('Only DRAFT campaigns can materialize an audience');
      }

      const uniqueGroupIds = await this.validateGroupsForTenant(tx, tenantId, dto.groupIds);
      const existingConfig = toRecord(existing.configJson);

      if (existing.materializationStatus === CampaignMaterializationStatus.COMPLETED) {
        if (this.areAudienceSelectionsEqual(existingConfig, uniqueGroupIds, normalizedFilters)) {
          const summary = toAudienceSummary(existing.audienceSummaryJson) ?? {
            selectedCount: 0,
            deduplicatedCount: 0,
            duplicateCount: 0,
            eligibleCount: 0,
            excludedCount: 0,
            materializedCount: 0,
            batchCount: 0,
            exclusionsByReason: this.emptyExclusionsByReason(),
          };
          return {
            alreadyMaterialized: true as const,
            campaign: toCampaignDto(existing),
            summary,
            uniqueGroupIds,
          };
        }
        throw new ConflictError('Campaign audience is already materialized and immutable');
      }

      if (
        existing.materializationStatus === CampaignMaterializationStatus.IN_PROGRESS &&
        existing.materializationLeaseExpiresAt &&
        existing.materializationLeaseExpiresAt.getTime() > Date.now()
      ) {
        throw new ConflictError('Campaign audience materialization is already in progress');
      }

      const existingRecipientCount = await tx.campaignRecipient.count({
        where: { tenantId, campaignId },
      });
      const existingExclusionCount = await tx.campaignAudienceExclusion.count({
        where: { tenantId, campaignId },
      });
      if (
        (existingRecipientCount > 0 || existingExclusionCount > 0) &&
        existingConfig['audience'] &&
        !this.areAudienceSelectionsEqual(existingConfig, uniqueGroupIds, normalizedFilters)
      ) {
        throw new ConflictError(
          'Retry must use the same audience selection as the interrupted materialization',
        );
      }

      const normalizedSelection = {
        groupIds: uniqueGroupIds,
        filters: normalizedFilters,
      };
      const nextConfig = {
        ...existingConfig,
        audience: normalizedSelection,
      };

      await tx.campaign.update({
        where: { id: existing.id },
        data: {
          materializationStatus: CampaignMaterializationStatus.IN_PROGRESS,
          materializationOwnerId: ownerId,
          materializationLeaseExpiresAt: new Date(Date.now() + leaseDurationMs),
          materializationError: null,
          configJson: nextConfig as Prisma.InputJsonValue,
          updatedByUserId: actorUserId,
        },
      });

      return {
        alreadyMaterialized: false as const,
        uniqueGroupIds,
      };
    });

    if (acquired.alreadyMaterialized) {
      return {
        campaign: acquired.campaign,
        summary: acquired.summary,
        alreadyMaterialized: true,
      };
    }

    const { uniqueGroupIds } = acquired;
    const contactWhere = this.buildAudienceContactFilter(tenantId, uniqueGroupIds, dto.filters);
    const capturedAtIso = new Date().toISOString();
    let batchNumber = 0;

    try {
      await hooks?.onBeforeFirstBatch?.();

      let cursorId: string | undefined;
      while (true) {
        batchNumber += 1;
        const currentBatchNumber = batchNumber;

        const step = await this.db.withTenantAndUserContext(tenantId, actorUserId, async (tx) => {
          const lockedRows = await tx.$queryRaw<
            Array<{
              id: string;
              status: CampaignStatus;
              materialization_status: CampaignMaterializationStatus;
              materialization_owner_id: string | null;
            }>
          >`
            SELECT id, status, materialization_status, materialization_owner_id
            FROM campaigns
            WHERE id = ${campaignId}::uuid AND tenant_id = ${tenantId}::uuid
            FOR UPDATE
          `;
          const locked = lockedRows[0];
          if (
            !locked ||
            locked.status !== CampaignStatus.DRAFT ||
            locked.materialization_status !== CampaignMaterializationStatus.IN_PROGRESS ||
            locked.materialization_owner_id !== ownerId
          ) {
            throw new ConflictError('Materialization ownership lost');
          }

          await tx.campaign.update({
            where: { id: campaignId },
            data: {
              materializationLeaseExpiresAt: new Date(Date.now() + leaseDurationMs),
            },
          });

          const batch = await tx.contact.findMany({
            where: cursorId ? { AND: [contactWhere, { id: { gt: cursorId } }] } : contactWhere,
            select: {
              id: true,
              phoneE164: true,
              name: true,
              attributesJson: true,
              consentStatus: true,
              deletedAt: true,
              groupMemberships: {
                where: { tenantId, groupId: { in: uniqueGroupIds } },
                select: { groupId: true },
                orderBy: { groupId: 'asc' },
              },
              consentRecords: {
                where: { purpose: { in: [...MARKETING_CONSENT_PURPOSES] } },
                orderBy: CONSENT_RECORD_ORDER_BY,
                take: 1,
                select: { purpose: true, status: true },
              },
            },
            orderBy: { id: 'asc' },
            take: dto.batchSize,
          });
          if (batch.length === 0) {
            return { done: true as const, lastId: cursorId };
          }

          const batchContactIds = batch.map((c) => c.id);
          const existingRecipients = await tx.campaignRecipient.findMany({
            where: { tenantId, campaignId, contactId: { in: batchContactIds } },
            select: { contactId: true },
          });
          const existingExclusions = await tx.campaignAudienceExclusion.findMany({
            where: { tenantId, campaignId, contactId: { in: batchContactIds } },
            select: { contactId: true },
          });
          const alreadyDecidedIds = new Set<string>([
            ...existingRecipients.map((r) => r.contactId),
            ...existingExclusions.map((e) => e.contactId),
          ]);

          const eligibleRows: Prisma.CampaignRecipientCreateManyInput[] = [];
          const exclusionRows: Prisma.CampaignAudienceExclusionCreateManyInput[] = [];

          for (const c of batch) {
            if (alreadyDecidedIds.has(c.id)) {
              continue;
            }
            const decision = this.classifyContactEligibility(c);
            const sourceGroupIds = c.groupMemberships.map((gm) => gm.groupId);
            const snapshot = this.buildSnapshot(
              c,
              decision.effectiveConsentStatus,
              sourceGroupIds,
              capturedAtIso,
            );

            if (decision.eligible) {
              eligibleRows.push({
                tenantId,
                campaignId,
                contactId: c.id,
                status: CampaignRecipientStatus.PENDING,
                snapshotVersion: 1,
                snapshotJson: snapshot as unknown as Prisma.InputJsonValue,
              });
            } else {
              exclusionRows.push({
                tenantId,
                campaignId,
                contactId: c.id,
                reason: decision.reason,
                detail: decision.detail,
                snapshotJson: snapshot as unknown as Prisma.InputJsonValue,
              });
            }
          }

          if (eligibleRows.length > 0) {
            await tx.campaignRecipient.createMany({ data: eligibleRows, skipDuplicates: true });
          }

          await hooks?.onBetweenRecipientAndExclusion?.(currentBatchNumber);

          if (exclusionRows.length > 0) {
            await tx.campaignAudienceExclusion.createMany({
              data: exclusionRows,
              skipDuplicates: true,
            });
          }

          return {
            done: batch.length < dto.batchSize,
            lastId: batch[batch.length - 1]!.id,
          };
        });

        await hooks?.onAfterBatchCommit?.(currentBatchNumber);

        if (step.done) {
          break;
        }
        cursorId = step.lastId;
      }

      return await this.db.withTenantAndUserContext(tenantId, actorUserId, async (tx) => {
        const lockedRows = await tx.$queryRaw<
          Array<{
            id: string;
            status: CampaignStatus;
            materialization_status: CampaignMaterializationStatus;
            materialization_owner_id: string | null;
          }>
        >`
          SELECT id, status, materialization_status, materialization_owner_id
          FROM campaigns
          WHERE id = ${campaignId}::uuid AND tenant_id = ${tenantId}::uuid
          FOR UPDATE
        `;
        const locked = lockedRows[0];
        if (
          !locked ||
          locked.status !== CampaignStatus.DRAFT ||
          locked.materialization_status !== CampaignMaterializationStatus.IN_PROGRESS ||
          locked.materialization_owner_id !== ownerId
        ) {
          throw new ConflictError('Materialization ownership lost');
        }

        const selectedCount = await tx.contactGroupMember.count({
          where: {
            tenantId,
            groupId: { in: uniqueGroupIds },
            contact: contactWhere,
          },
        });
        const deduplicatedCount = await tx.contact.count({ where: contactWhere });
        const materializedCount = await tx.campaignRecipient.count({
          where: { tenantId, campaignId },
        });
        const excludedCount = await tx.campaignAudienceExclusion.count({
          where: { tenantId, campaignId },
        });
        const groupedExclusions = await tx.campaignAudienceExclusion.groupBy({
          by: ['reason'],
          where: { tenantId, campaignId },
          _count: { _all: true },
        });

        const exclusionsByReason = this.emptyExclusionsByReason();
        for (const group of groupedExclusions) {
          exclusionsByReason[group.reason as CampaignExclusionReasonDto] = group._count._all;
        }

        const computedBatchCount =
          deduplicatedCount === 0
            ? 0
            : Math.max(batchNumber, Math.ceil(deduplicatedCount / dto.batchSize));

        const summary: CampaignAudienceSummaryDto = {
          selectedCount,
          deduplicatedCount,
          duplicateCount: Math.max(0, selectedCount - deduplicatedCount),
          eligibleCount: materializedCount,
          excludedCount,
          materializedCount,
          batchCount: computedBatchCount,
          exclusionsByReason,
        };

        const updated = await tx.campaign.update({
          where: { id: campaignId },
          data: {
            materializationStatus: CampaignMaterializationStatus.COMPLETED,
            materializedAt: new Date(),
            materializationOwnerId: null,
            materializationLeaseExpiresAt: null,
            materializationError: null,
            audienceSummaryJson: summary as unknown as Prisma.InputJsonValue,
            updatedByUserId: actorUserId,
          },
          include: CAMPAIGN_INCLUDE,
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId,
            action: 'campaign.audience.materialized',
            resourceType: 'campaign',
            resourceId: updated.id,
            ip: ip ?? null,
            metadataJson: summary as unknown as Prisma.InputJsonValue,
          },
        });

        return {
          campaign: toCampaignDto(updated),
          summary,
          alreadyMaterialized: false,
        };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Audience materialization failed';
      try {
        await this.db.withTenantAndUserContext(tenantId, actorUserId, async (tx) => {
          await tx.campaign.updateMany({
            where: {
              id: campaignId,
              tenantId,
              materializationOwnerId: ownerId,
              materializationStatus: CampaignMaterializationStatus.IN_PROGRESS,
            },
            data: {
              materializationStatus: CampaignMaterializationStatus.FAILED,
              materializationOwnerId: null,
              materializationLeaseExpiresAt: null,
              materializationError: message.slice(0, 500),
              updatedByUserId: actorUserId,
            },
          });
        });
      } catch {
        // Preserve original failure if failure recording itself fails
      }
      throw error;
    }
  }

  async getAudienceStatus(
    tenantId: string,
    campaignId: string,
  ): Promise<CampaignAudienceStatusDto> {
    return this.db.withTenantContext(tenantId, async (tx) => {
      const row = await tx.campaign.findFirst({
        where: { id: campaignId, tenantId },
        select: {
          id: true,
          materializationStatus: true,
          materializedAt: true,
          materializationLeaseExpiresAt: true,
          materializationError: true,
          audienceSummaryJson: true,
        },
      });
      if (!row) {
        throw new NotFoundError('Campaign not found');
      }
      return {
        campaignId: row.id,
        materializationStatus: row.materializationStatus as CampaignMaterializationStatusDto,
        materializedAt: row.materializedAt ? row.materializedAt.toISOString() : null,
        materializationLeaseExpiresAt: row.materializationLeaseExpiresAt
          ? row.materializationLeaseExpiresAt.toISOString()
          : null,
        materializationError: row.materializationError,
        summary: toAudienceSummary(row.audienceSummaryJson),
      };
    });
  }

  async listCampaignExclusions(
    tenantId: string,
    campaignId: string,
    query: ListCampaignExclusionsQueryDto,
  ): Promise<CursorPaginatedResultDto<CampaignAudienceExclusionDto>> {
    return this.db.withTenantContext(tenantId, async (tx) => {
      const campaign = await tx.campaign.findFirst({
        where: { id: campaignId, tenantId },
        select: { id: true },
      });
      if (!campaign) {
        throw new NotFoundError('Campaign not found');
      }

      const where: Prisma.CampaignAudienceExclusionWhereInput = { tenantId, campaignId };
      if (query.reason !== 'ALL') {
        where.reason = query.reason as CampaignExclusionReason;
      }

      const rows = await tx.campaignAudienceExclusion.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: query.limit + 1,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      });

      const hasMore = rows.length > query.limit;
      const sliced = hasMore ? rows.slice(0, query.limit) : rows;
      return {
        items: sliced.map((r) => ({
          id: r.id,
          tenantId: r.tenantId,
          campaignId: r.campaignId,
          contactId: r.contactId,
          reason: r.reason as CampaignExclusionReasonDto,
          detail: r.detail,
          snapshot: toRecord(r.snapshotJson),
          createdAt: r.createdAt.toISOString(),
        })),
        nextCursor: hasMore && sliced.length > 0 ? sliced[sliced.length - 1]!.id : null,
        hasMore,
      };
    });
  }

  private async validateHeaderMediaAssetForTenant(
    tx: Prisma.TransactionClient,
    tenantId: string,
    rawMediaAssetId: unknown,
  ): Promise<string | null> {
    if (rawMediaAssetId === undefined || rawMediaAssetId === null || rawMediaAssetId === '') {
      return null;
    }
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (typeof rawMediaAssetId !== 'string' || !uuidRegex.test(rawMediaAssetId)) {
      throw new ValidationError('config.headerMediaAssetId must be a valid media asset UUID');
    }

    const asset = await tx.mediaAsset.findFirst({
      where: { id: rawMediaAssetId, tenantId, deletedAt: null },
      select: { id: true, mediaType: true, processingStatus: true, scanStatus: true },
    });
    if (!asset) {
      throw new AppError(
        422,
        'UNPROCESSABLE_ENTITY',
        'Header image media asset was not found for this tenant',
      );
    }
    if (asset.mediaType !== MediaType.IMAGE) {
      throw new AppError(
        422,
        'UNPROCESSABLE_ENTITY',
        'Campaign header media asset must be an IMAGE',
      );
    }
    if (asset.processingStatus !== MediaProcessingStatus.READY) {
      throw new AppError(
        422,
        'UNPROCESSABLE_ENTITY',
        'Header image media asset is not ready for dispatch',
      );
    }
    if (asset.scanStatus === MediaScanStatus.INFECTED) {
      throw new AppError(
        422,
        'UNPROCESSABLE_ENTITY',
        'Header image media asset failed security scanning',
      );
    }
    return asset.id;
  }

  private async validateTemplateCompatibilityForDispatch(
    tx: Prisma.TransactionClient,
    tenantId: string,
    componentsJson: Prisma.JsonValue,
    configJson: Prisma.JsonValue,
  ): Promise<void> {
    const components = Array.isArray(componentsJson) ? componentsJson : [];
    const config = toRecord(configJson);
    const rawVars = config['templateVariables'];
    const templateVariables =
      typeof rawVars === 'object' && rawVars !== null && !Array.isArray(rawVars)
        ? (rawVars as Record<string, unknown>)
        : {};
    const requiredIndices = new Set<number>();

    for (const raw of components) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
      const comp = raw as Record<string, unknown>;
      const type = typeof comp['type'] === 'string' ? comp['type'].toUpperCase() : '';

      if (type === 'HEADER') {
        const format = typeof comp['format'] === 'string' ? comp['format'].toUpperCase() : 'TEXT';
        if (format === 'IMAGE') {
          const validAssetId = await this.validateHeaderMediaAssetForTenant(
            tx,
            tenantId,
            config['headerMediaAssetId'],
          );
          if (!validAssetId) {
            throw new AppError(
              422,
              'UNPROCESSABLE_ENTITY',
              'A header image is required for templates with an IMAGE header',
            );
          }
        } else if (format !== 'TEXT') {
          throw new AppError(
            422,
            'UNPROCESSABLE_ENTITY',
            `Template header format ${format} is not supported for campaign dispatch yet`,
          );
        }
        const text = typeof comp['text'] === 'string' ? comp['text'] : '';
        for (const m of text.matchAll(/\{\{(\d+)\}\}/g)) {
          requiredIndices.add(Number(m[1]));
        }
      } else if (type === 'BODY') {
        const text = typeof comp['text'] === 'string' ? comp['text'] : '';
        for (const m of text.matchAll(/\{\{(\d+)\}\}/g)) {
          requiredIndices.add(Number(m[1]));
        }
      } else if (type === 'BUTTONS' && Array.isArray(comp['buttons'])) {
        for (const btn of comp['buttons']) {
          if (typeof btn !== 'object' || btn === null) continue;
          const b = btn as Record<string, unknown>;
          const url = typeof b['url'] === 'string' ? b['url'] : '';
          if (/\{\{\d+\}\}/.test(url)) {
            throw new AppError(
              422,
              'UNPROCESSABLE_ENTITY',
              'Templates with dynamic URL button parameters are not supported for campaign dispatch yet',
            );
          }
        }
      }
    }

    for (const idx of [...requiredIndices].sort((a, b) => a - b)) {
      const val = templateVariables[String(idx)];
      if (typeof val !== 'string' || val.trim().length === 0) {
        throw new AppError(
          422,
          'UNPROCESSABLE_ENTITY',
          `Template variable {{${idx}}} requires a mapping in campaign config.templateVariables`,
        );
      }
    }
  }

  async requestCampaignDispatch(
    tenantId: string,
    actorUserId: string,
    campaignId: string,
    ip?: string,
  ): Promise<{
    campaign: CampaignDto;
    alreadyDispatched: boolean;
    dispatchGeneration: number;
    dispatchEnqueuedAt: Date | null;
    dispatchPreparedAt: Date | null;
  }> {
    return this.db.withTenantAndUserContext(tenantId, actorUserId, async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM campaigns
        WHERE id = ${campaignId}::uuid AND tenant_id = ${tenantId}::uuid
        FOR UPDATE
      `;

      const existing = await tx.campaign.findFirst({
        where: { id: campaignId, tenantId },
        include: {
          template: {
            select: { id: true, name: true, language: true, status: true, componentsJson: true },
          },
        },
      });
      if (!existing) {
        throw new NotFoundError('Campaign not found');
      }

      if (existing.status === CampaignStatus.QUEUED || existing.status === CampaignStatus.RUNNING) {
        return {
          campaign: toCampaignDto(existing),
          alreadyDispatched: true,
          dispatchGeneration: existing.dispatchGeneration,
          dispatchEnqueuedAt: existing.dispatchEnqueuedAt,
          dispatchPreparedAt: existing.dispatchPreparedAt,
        };
      }

      if (
        existing.status !== CampaignStatus.DRAFT &&
        existing.status !== CampaignStatus.SCHEDULED
      ) {
        throw new ConflictError(
          `Campaign in ${normalizeCampaignStatus(existing.status)} status cannot be dispatched`,
        );
      }

      if (existing.materializationStatus !== CampaignMaterializationStatus.COMPLETED) {
        throw new ConflictError('Campaign audience must finish materialization before dispatch');
      }

      if (!existing.template) {
        throw new AppError(
          422,
          'UNPROCESSABLE_ENTITY',
          'An APPROVED template is required before campaign dispatch',
        );
      }
      if (existing.template.status !== TemplateStatus.APPROVED) {
        throw new AppError(
          422,
          'UNPROCESSABLE_ENTITY',
          'Only APPROVED WhatsApp templates can be dispatched',
        );
      }
      await this.validateTemplateCompatibilityForDispatch(
        tx,
        tenantId,
        existing.template.componentsJson,
        existing.configJson,
      );

      const nextGeneration = existing.dispatchGeneration + 1;
      const updated = await tx.campaign.update({
        where: { id: existing.id },
        data: {
          status: CampaignStatus.QUEUED,
          dispatchGeneration: nextGeneration,
          dispatchOwnerId: null,
          dispatchLeaseExpiresAt: null,
          dispatchEnqueuedAt: null,
          dispatchPreparedAt: null,
          dispatchError: null,
          updatedByUserId: actorUserId,
        },
        include: CAMPAIGN_INCLUDE,
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId,
          action: 'campaign.dispatch.requested',
          resourceType: 'campaign',
          resourceId: updated.id,
          ip: ip ?? null,
          metadataJson: {
            previousStatus: existing.status,
            dispatchGeneration: nextGeneration,
          },
        },
      });

      return {
        campaign: toCampaignDto(updated),
        alreadyDispatched: false,
        dispatchGeneration: nextGeneration,
        dispatchEnqueuedAt: null,
        dispatchPreparedAt: null,
      };
    });
  }

  async markDispatchEnqueued(
    tenantId: string,
    campaignId: string,
    dispatchGeneration: number,
  ): Promise<void> {
    await this.db.withTenantContext(tenantId, async (tx) => {
      await tx.campaign.updateMany({
        where: {
          id: campaignId,
          tenantId,
          dispatchGeneration,
          status: { in: [CampaignStatus.QUEUED, CampaignStatus.RUNNING] },
        },
        data: {
          dispatchEnqueuedAt: new Date(),
        },
      });
    });
  }

  async recoverTenantCampaignDispatches(
    tenantId: string,
    dispatcher: {
      enqueue: (payload: {
        campaignId: string;
        tenantId: string;
        dispatchGeneration: number;
        cursorId?: string | null;
        trigger?: 'manual' | 'continuation' | 'recovery';
      }) => Promise<void>;
    },
    logger?: { warn: (obj: Record<string, unknown>, msg: string) => void },
    limit = 20,
  ): Promise<{ recovered: number; staleReclaimed: number; failed: number }> {
    const now = new Date();
    const staleQueuedCutoff = new Date(now.getTime() - 60_000);

    const { candidates, staleReclaimed } = await this.db.withTenantContext(tenantId, async (tx) => {
      const recoveredItems: Array<{ campaignId: string; dispatchGeneration: number }> = [];
      let reclaimedCount = 0;

      // 1. Reclaim RUNNING campaigns with expired leases that have not completed preparation
      const expiredRunning = await tx.campaign.findMany({
        where: {
          tenantId,
          status: CampaignStatus.RUNNING,
          dispatchPreparedAt: null,
          dispatchLeaseExpiresAt: { not: null, lte: now },
        },
        orderBy: [{ dispatchLeaseExpiresAt: 'asc' }, { id: 'asc' }],
        take: limit,
        select: { id: true },
      });

      for (const row of expiredRunning) {
        const lockedRows = await tx.$queryRaw<
          Array<{
            id: string;
            status: CampaignStatus;
            dispatch_generation: number;
            dispatch_lease_expires_at: Date | null;
            dispatch_prepared_at: Date | null;
          }>
        >`
          SELECT id, status, dispatch_generation, dispatch_lease_expires_at, dispatch_prepared_at
          FROM campaigns
          WHERE id = ${row.id}::uuid AND tenant_id = ${tenantId}::uuid
          FOR UPDATE
        `;
        const locked = lockedRows[0];
        if (
          !locked ||
          locked.status !== CampaignStatus.RUNNING ||
          locked.dispatch_prepared_at !== null ||
          !locked.dispatch_lease_expires_at ||
          locked.dispatch_lease_expires_at.getTime() > Date.now()
        ) {
          continue;
        }
        const nextGen = locked.dispatch_generation + 1;
        await tx.campaign.update({
          where: { id: locked.id },
          data: {
            dispatchGeneration: nextGen,
            dispatchOwnerId: null,
            dispatchLeaseExpiresAt: null,
            dispatchEnqueuedAt: null,
          },
        });
        reclaimedCount += 1;
        recoveredItems.push({ campaignId: locked.id, dispatchGeneration: nextGen });
      }

      // 2. Enqueue QUEUED campaigns where initial enqueue failed or job was never claimed
      const pendingQueued = await tx.campaign.findMany({
        where: {
          tenantId,
          status: CampaignStatus.QUEUED,
          dispatchPreparedAt: null,
          OR: [
            { dispatchEnqueuedAt: null },
            { dispatchOwnerId: null, updatedAt: { lt: staleQueuedCutoff } },
          ],
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit,
        select: { id: true, dispatchGeneration: true },
      });

      for (const q of pendingQueued) {
        recoveredItems.push({ campaignId: q.id, dispatchGeneration: q.dispatchGeneration });
      }

      return { candidates: recoveredItems, staleReclaimed: reclaimedCount };
    });

    let recovered = 0;
    let failed = 0;
    for (const item of candidates) {
      try {
        await dispatcher.enqueue({
          campaignId: item.campaignId,
          tenantId,
          dispatchGeneration: item.dispatchGeneration,
          trigger: 'recovery',
        });
        await this.markDispatchEnqueued(tenantId, item.campaignId, item.dispatchGeneration);
        recovered += 1;
      } catch (err) {
        failed += 1;
        logger?.warn(
          {
            tenantId,
            campaignId: item.campaignId,
            errName: err instanceof Error ? err.name : 'UnknownError',
          },
          'Campaign dispatch recovery enqueue failed',
        );
      }
    }

    return { recovered, staleReclaimed, failed };
  }
}
