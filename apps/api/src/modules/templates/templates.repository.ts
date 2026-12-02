import { type DatabaseService, Prisma, TemplateStatus } from '@whatsapp-saas/database';
import type { MessageTemplateDto, PaginatedResultDto } from '@whatsapp-saas/shared-types';
import { NotFoundError } from '../../common/errors/app-error.js';
import type { MetaTemplateInfo } from '../meta/meta.client.js';
import type { ListTemplatesQueryDto } from './templates.schema.js';

export interface TrustedWabaRecord {
  id: string;
  tenantId: string;
  metaWabaId: string;
  displayName: string;
  credentialRef: string | null;
}

function mapMetaTemplateStatus(rawStatus: string): TemplateStatus {
  const upper = rawStatus.trim().toUpperCase();
  if (upper === 'APPROVED') return TemplateStatus.APPROVED;
  if (upper === 'REJECTED') return TemplateStatus.REJECTED;
  if (upper === 'PAUSED') return TemplateStatus.PAUSED;
  if (upper === 'DISABLED' || upper === 'DELETED') return TemplateStatus.DISABLED;
  if (upper === 'DRAFT') return TemplateStatus.DRAFT;
  return TemplateStatus.PENDING;
}

export class TemplatesRepository {
  constructor(private readonly db: DatabaseService) {}

  async findTrustedWaba(
    tenantId: string,
    userId: string,
    wabaId?: string,
  ): Promise<TrustedWabaRecord> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const waba = wabaId
        ? await tx.whatsappBusinessAccount.findFirst({
            where: { id: wabaId, tenantId },
            select: {
              id: true,
              tenantId: true,
              metaWabaId: true,
              displayName: true,
              credentialRef: true,
            },
          })
        : await tx.whatsappBusinessAccount.findFirst({
            where: { tenantId, status: 'CONNECTED' },
            orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
            select: {
              id: true,
              tenantId: true,
              metaWabaId: true,
              displayName: true,
              credentialRef: true,
            },
          });

      if (!waba) {
        throw new NotFoundError('No connected WhatsApp Business Account found for this workspace');
      }

      return waba;
    });
  }

  async listTemplates(
    tenantId: string,
    userId: string,
    query: ListTemplatesQueryDto,
  ): Promise<PaginatedResultDto<MessageTemplateDto>> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const where: Prisma.MessageTemplateWhereInput = { tenantId };
      if (query.wabaId) where.wabaId = query.wabaId;
      if (query.language) where.language = query.language;
      if (query.category) where.category = { equals: query.category, mode: 'insensitive' };
      if (query.status) where.status = query.status;
      if (query.search) {
        where.name = { contains: query.search, mode: 'insensitive' };
      }

      const skip = (query.page - 1) * query.pageSize;
      const [total, rows] = await Promise.all([
        tx.messageTemplate.count({ where }),
        tx.messageTemplate.findMany({
          where,
          orderBy: [{ updatedAt: 'desc' }, { name: 'asc' }],
          skip,
          take: query.pageSize,
          include: {
            waba: { select: { metaWabaId: true, displayName: true } },
          },
        }),
      ]);

      return {
        items: rows.map((row) => ({
          id: row.id,
          wabaId: row.wabaId,
          metaWabaId: row.waba.metaWabaId,
          wabaDisplayName: row.waba.displayName,
          metaTemplateId: row.metaTemplateId,
          name: row.name,
          language: row.language,
          category: row.category,
          status: row.status,
          components: Array.isArray(row.componentsJson) ? row.componentsJson : [],
          providerMetadata:
            typeof row.providerMetadataJson === 'object' &&
            row.providerMetadataJson !== null &&
            !Array.isArray(row.providerMetadataJson)
              ? (row.providerMetadataJson as Record<string, unknown>)
              : {},
          lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.toISOString() : null,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        })),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
      };
    });
  }

  async upsertSyncedTemplates(params: {
    tenantId: string;
    userId: string;
    wabaId: string;
    metaWabaId: string;
    templates: MetaTemplateInfo[];
    syncedAt: Date;
    ip?: string;
  }): Promise<{ createdCount: number; updatedCount: number }> {
    return this.db.withTenantAndUserContext(params.tenantId, params.userId, async (tx) => {
      // Serialize concurrent template syncs for the same WABA under READ COMMITTED.
      await tx.$queryRaw`
        SELECT id FROM "whatsapp_business_accounts"
        WHERE id = ${params.wabaId}::uuid AND tenant_id = ${params.tenantId}::uuid
        FOR UPDATE
      `;

      let createdCount = 0;
      let updatedCount = 0;
      const seenKeys = new Set<string>();

      for (const tpl of params.templates) {
        seenKeys.add(`${tpl.name}\0${tpl.language}`);
        const mappedStatus = mapMetaTemplateStatus(tpl.status);
        const providerMetadataJson = {
          rawStatus: tpl.status,
          qualityScore: tpl.qualityScore ?? null,
          rejectedReason: tpl.rejectedReason ?? null,
        } as Prisma.InputJsonValue;

        const existing = await tx.messageTemplate.findUnique({
          where: {
            wabaId_name_language: {
              wabaId: params.wabaId,
              name: tpl.name,
              language: tpl.language,
            },
          },
          select: { id: true },
        });

        if (existing) {
          await tx.messageTemplate.update({
            where: { id: existing.id },
            data: {
              metaTemplateId: tpl.id,
              category: tpl.category,
              status: mappedStatus,
              componentsJson: tpl.components as Prisma.InputJsonValue,
              providerMetadataJson,
              lastSyncedAt: params.syncedAt,
            },
          });
          updatedCount += 1;
        } else {
          await tx.messageTemplate.create({
            data: {
              tenantId: params.tenantId,
              wabaId: params.wabaId,
              metaTemplateId: tpl.id,
              name: tpl.name,
              language: tpl.language,
              category: tpl.category,
              status: mappedStatus,
              componentsJson: tpl.components as Prisma.InputJsonValue,
              providerMetadataJson,
              lastSyncedAt: params.syncedAt,
            },
          });
          createdCount += 1;
        }
      }

      // Reconcile templates that are no longer returned by Meta (mark DISABLED while preserving FK history)
      const existingTemplates = await tx.messageTemplate.findMany({
        where: { tenantId: params.tenantId, wabaId: params.wabaId },
        select: { id: true, name: true, language: true, status: true, providerMetadataJson: true },
      });
      let disabledCount = 0;
      for (const existing of existingTemplates) {
        if (
          !seenKeys.has(`${existing.name}\0${existing.language}`) &&
          existing.status !== TemplateStatus.DISABLED
        ) {
          const prevMeta =
            typeof existing.providerMetadataJson === 'object' &&
            existing.providerMetadataJson !== null &&
            !Array.isArray(existing.providerMetadataJson)
              ? (existing.providerMetadataJson as Record<string, unknown>)
              : {};
          await tx.messageTemplate.update({
            where: { id: existing.id },
            data: {
              status: TemplateStatus.DISABLED,
              lastSyncedAt: params.syncedAt,
              providerMetadataJson: {
                ...prevMeta,
                removedFromMeta: true,
              } as Prisma.InputJsonValue,
            },
          });
          disabledCount += 1;
        }
      }

      await tx.auditLog.create({
        data: {
          tenantId: params.tenantId,
          actorUserId: params.userId,
          action: 'template.synced',
          resourceType: 'whatsapp_business_account',
          resourceId: params.wabaId,
          ip: params.ip ?? null,
          metadataJson: {
            metaWabaId: params.metaWabaId,
            fetchedCount: params.templates.length,
            createdCount,
            updatedCount,
            disabledCount,
          },
        },
      });

      return { createdCount, updatedCount };
    });
  }
}
