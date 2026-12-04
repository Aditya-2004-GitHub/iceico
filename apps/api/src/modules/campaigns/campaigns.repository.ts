import {
  CampaignRecipientStatus,
  CampaignStatus,
  CampaignType,
  type DatabaseService,
  type Prisma,
  TemplateStatus,
} from '@whatsapp-saas/database';
import type {
  CampaignDto,
  CampaignRecipientDto,
  CampaignRecipientStatusDto,
  CampaignStatsDto,
  CampaignStatusDto,
  CampaignTypeDto,
  CursorPaginatedResultDto,
} from '@whatsapp-saas/shared-types';
import { ConflictError, NotFoundError, ValidationError } from '../../common/errors/app-error.js';
import type {
  CreateCampaignDto,
  ListCampaignRecipientsQueryDto,
  ListCampaignsQueryDto,
  UpdateCampaignDto,
} from './campaigns.schema.js';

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
    scheduledAt: row.scheduledAt ? row.scheduledAt.toISOString() : null,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    cancelledAt: row.cancelledAt ? row.cancelledAt.toISOString() : null,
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
    contactName: row.contact.name,
    contactPhoneE164: row.contact.phoneE164,
    contactConsentStatus: row.contact.consentStatus,
    status: row.status as CampaignRecipientStatusDto,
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
          ...(nextStatus === CampaignStatus.CANCELLED && !existing.cancelledAt
            ? { cancelledAt: now }
            : {}),
          updatedByUserId: actorUserId,
        },
      });
      if (conditionalUpdate.count !== 1) {
        throw new ConflictError('Campaign status changed concurrently; retry request');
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
        include: { _count: { select: { recipients: true } } },
      });
      if (!existing) {
        throw new NotFoundError('Campaign not found');
      }

      if (existing.status !== CampaignStatus.DRAFT) {
        throw new ConflictError('Only DRAFT campaigns can be deleted');
      }

      if (existing._count.recipients > 0) {
        throw new ConflictError('Campaigns with recipient history cannot be deleted');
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
}
