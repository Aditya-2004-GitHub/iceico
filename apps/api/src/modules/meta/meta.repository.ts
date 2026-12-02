import {
  Prisma,
  type DatabaseService,
  PhoneNumberStatus,
  WabaStatus,
} from '@whatsapp-saas/database';
import { ConflictError, NotFoundError } from '../../common/errors/app-error.js';

export interface ConnectedPhoneNumberDto {
  id: string;
  metaPhoneNumberId: string;
  displayPhoneNumber: string;
  qualityRating: string | null;
  status: PhoneNumberStatus;
  createdAt: string;
  updatedAt: string;
}

export interface ConnectedWabaDto {
  id: string;
  tenantId: string;
  metaWabaId: string;
  displayName: string;
  status: WabaStatus;
  tokenStatus: string;
  hasCredentialRef: boolean;
  metadata: Record<string, unknown>;
  phoneNumbers: ConnectedPhoneNumberDto[];
  createdAt: string;
  updatedAt: string;
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

function sanitizeMetadata(json: Prisma.JsonValue): Record<string, unknown> {
  if (typeof json === 'object' && json !== null && !Array.isArray(json)) {
    return json as Record<string, unknown>;
  }
  return {};
}

export class MetaRepository {
  constructor(private readonly db: DatabaseService) {}

  async listConnectedAssets(tenantId: string, userId: string): Promise<ConnectedWabaDto[]> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const wabas = await tx.whatsappBusinessAccount.findMany({
        where: { tenantId },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        include: {
          phoneNumbers: {
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          },
        },
      });

      return wabas.map((waba) => {
        const meta = sanitizeMetadata(waba.metadataJson);
        return {
          id: waba.id,
          tenantId: waba.tenantId,
          metaWabaId: waba.metaWabaId,
          displayName: waba.displayName,
          status: waba.status,
          tokenStatus:
            typeof meta['tokenStatus'] === 'string' ? meta['tokenStatus'] : 'UNCONFIGURED',
          hasCredentialRef: Boolean(waba.credentialRef),
          metadata: meta,
          phoneNumbers: waba.phoneNumbers.map((pn) => ({
            id: pn.id,
            metaPhoneNumberId: pn.metaPhoneNumberId,
            displayPhoneNumber: pn.displayPhoneNumber,
            qualityRating: pn.qualityRating,
            status: pn.status,
            createdAt: pn.createdAt.toISOString(),
            updatedAt: pn.updatedAt.toISOString(),
          })),
          createdAt: waba.createdAt.toISOString(),
          updatedAt: waba.updatedAt.toISOString(),
        };
      });
    });
  }

  async recordAuditEvent(params: {
    tenantId: string;
    userId: string;
    action: string;
    resourceType: string;
    resourceId?: string;
    ip?: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    await this.db.withTenantAndUserContext(params.tenantId, params.userId, async (tx) => {
      await tx.auditLog.create({
        data: {
          tenantId: params.tenantId,
          actorUserId: params.userId,
          action: params.action,
          resourceType: params.resourceType,
          resourceId: params.resourceId ?? null,
          ip: params.ip ?? null,
          metadataJson: (params.metadata ?? {}) as Prisma.InputJsonValue,
        },
      });
    });
  }

  async connectTenantAssets(params: {
    tenantId: string;
    userId: string;
    metaWabaId: string;
    displayName: string;
    credentialRef?: string;
    metadataJson: Record<string, unknown>;
    phoneNumbers: Array<{
      metaPhoneNumberId: string;
      displayPhoneNumber: string;
      qualityRating?: string;
      status?: PhoneNumberStatus;
    }>;
    ip?: string;
  }): Promise<ConnectedWabaDto> {
    try {
      return await this.db.withTenantAndUserContext(params.tenantId, params.userId, async (tx) => {
        const existingWaba = await tx.whatsappBusinessAccount.findFirst({
          where: { tenantId: params.tenantId, metaWabaId: params.metaWabaId },
        });

        const waba = existingWaba
          ? await tx.whatsappBusinessAccount.update({
              where: { id: existingWaba.id },
              data: {
                displayName: params.displayName,
                status: WabaStatus.CONNECTED,
                credentialRef: params.credentialRef ?? 'meta:oauth-pending-kms',
                metadataJson: params.metadataJson as Prisma.InputJsonValue,
              },
            })
          : await tx.whatsappBusinessAccount.create({
              data: {
                tenantId: params.tenantId,
                metaWabaId: params.metaWabaId,
                displayName: params.displayName,
                status: WabaStatus.CONNECTED,
                credentialRef: params.credentialRef ?? 'meta:oauth-pending-kms',
                metadataJson: params.metadataJson as Prisma.InputJsonValue,
              },
            });

        const persistedPhones: ConnectedPhoneNumberDto[] = [];
        for (const pn of params.phoneNumbers) {
          const existingPhone = await tx.phoneNumber.findFirst({
            where: { tenantId: params.tenantId, metaPhoneNumberId: pn.metaPhoneNumberId },
          });

          const savedPhone = existingPhone
            ? await tx.phoneNumber.update({
                where: { id: existingPhone.id },
                data: {
                  wabaId: waba.id,
                  displayPhoneNumber: pn.displayPhoneNumber,
                  qualityRating: pn.qualityRating ?? null,
                  status: pn.status ?? PhoneNumberStatus.CONNECTED,
                },
              })
            : await tx.phoneNumber.create({
                data: {
                  tenantId: params.tenantId,
                  wabaId: waba.id,
                  metaPhoneNumberId: pn.metaPhoneNumberId,
                  displayPhoneNumber: pn.displayPhoneNumber,
                  qualityRating: pn.qualityRating ?? null,
                  status: pn.status ?? PhoneNumberStatus.CONNECTED,
                },
              });

          persistedPhones.push({
            id: savedPhone.id,
            metaPhoneNumberId: savedPhone.metaPhoneNumberId,
            displayPhoneNumber: savedPhone.displayPhoneNumber,
            qualityRating: savedPhone.qualityRating,
            status: savedPhone.status,
            createdAt: savedPhone.createdAt.toISOString(),
            updatedAt: savedPhone.updatedAt.toISOString(),
          });
        }

        await tx.auditLog.create({
          data: {
            tenantId: params.tenantId,
            actorUserId: params.userId,
            action: 'meta.waba.connected',
            resourceType: 'whatsapp_business_account',
            resourceId: waba.id,
            ip: params.ip ?? null,
            metadataJson: {
              metaWabaId: params.metaWabaId,
              phoneCount: persistedPhones.length,
              mode: 'development',
            },
          },
        });

        return {
          id: waba.id,
          tenantId: waba.tenantId,
          metaWabaId: waba.metaWabaId,
          displayName: waba.displayName,
          status: waba.status,
          tokenStatus: 'VALIDATED_NOT_PERSISTED',
          hasCredentialRef: Boolean(waba.credentialRef),
          metadata: sanitizeMetadata(waba.metadataJson),
          phoneNumbers: persistedPhones,
          createdAt: waba.createdAt.toISOString(),
          updatedAt: waba.updatedAt.toISOString(),
        };
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ConflictError(
          'WhatsApp Business Account or phone number is already connected to another workspace',
          'WHATSAPP_ASSET_CONFLICT',
        );
      }
      throw error;
    }
  }

  async disconnectWaba(
    tenantId: string,
    userId: string,
    wabaId: string,
    ip?: string,
  ): Promise<{ disconnected: true; wabaId: string }> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const existing = await tx.whatsappBusinessAccount.findFirst({
        where: { id: wabaId, tenantId },
        select: { id: true, metaWabaId: true },
      });

      if (!existing) {
        throw new NotFoundError('WhatsApp Business Account not found');
      }

      await tx.whatsappBusinessAccount.delete({
        where: { id: existing.id },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId: userId,
          action: 'meta.waba.disconnected',
          resourceType: 'whatsapp_business_account',
          resourceId: existing.id,
          ip: ip ?? null,
          metadataJson: {
            metaWabaId: existing.metaWabaId,
          },
        },
      });

      return { disconnected: true, wabaId: existing.id };
    });
  }
}
