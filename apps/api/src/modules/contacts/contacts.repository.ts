import { ConsentStatus, type DatabaseService, Prisma } from '@whatsapp-saas/database';
import {
  CONSENT_RECORD_ORDER_BY,
  MARKETING_CONSENT_PURPOSES,
  resolveEffectiveMarketingConsent,
  resolveEffectiveTransactionalConsent,
  TRANSACTIONAL_CONSENT_PURPOSES,
} from '@whatsapp-saas/shared-utils';
import type {
  ConsentRecordDto,
  ContactDto,
  ContactImportErrorItem,
  ContactImportResultDto,
  ContactSuppressionDto,
  PaginatedResultDto,
} from '@whatsapp-saas/shared-types';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../common/errors/app-error.js';
import { parseContactsCsv, serializeContactsToCsv } from './contacts.csv.js';
import { normalizePhoneE164 } from './contacts.phone.js';
import type {
  BulkRecordConsentDto,
  CreateContactDto,
  ImportContactsCsvDto,
  ListContactsQueryDto,
  RecordConsentDto,
  UpdateContactDto,
} from './contacts.schema.js';

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

function sanitizeAttributes(
  json: Prisma.JsonValue,
): Record<string, string | number | boolean | null> {
  if (typeof json === 'object' && json !== null && !Array.isArray(json)) {
    return json as Record<string, string | number | boolean | null>;
  }
  return {};
}

type ContactWithGroups = Prisma.ContactGetPayload<{
  include: {
    groupMemberships: {
      include: {
        group: { select: { id: true; name: true } };
      };
    };
  };
}>;

function mapContactDto(row: ContactWithGroups): ContactDto {
  return {
    id: row.id,
    phoneE164: row.phoneE164,
    name: row.name,
    email: row.email,
    source: row.source,
    attributes: sanitizeAttributes(row.attributesJson),
    consentStatus: row.consentStatus,
    lastConsentAt: row.lastConsentAt ? row.lastConsentAt.toISOString() : null,
    lastConsentSource: row.lastConsentSource,
    archived: row.deletedAt !== null,
    deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
    groups: row.groupMemberships.map((gm) => ({
      id: gm.group.id,
      name: gm.group.name,
    })),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapConsentRecordDto(row: {
  id: string;
  contactId: string;
  purpose: string;
  status: ConsentStatus;
  source: string;
  capturedAt: Date;
  evidenceRef: string | null;
  createdAt: Date;
}): ConsentRecordDto {
  return {
    id: row.id,
    contactId: row.contactId,
    purpose: row.purpose,
    status: row.status,
    source: row.source,
    capturedAt: row.capturedAt.toISOString(),
    evidenceRef: row.evidenceRef,
    createdAt: row.createdAt.toISOString(),
  };
}

const SIMPLE_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class ContactsRepository {
  constructor(private readonly db: DatabaseService) {}

  async createContact(
    tenantId: string,
    userId: string,
    dto: CreateContactDto,
    ip?: string,
  ): Promise<ContactDto> {
    const phoneE164 = normalizePhoneE164(dto.phone, dto.defaultCountryCode);
    if (!phoneE164) {
      throw new ValidationError(
        'Invalid phone number; provide valid E.164 format (e.g. +919876543210)',
      );
    }

    try {
      return await this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
        const created = await tx.contact.create({
          data: {
            tenantId,
            phoneE164,
            name: dto.name ?? null,
            email: dto.email ?? null,
            source: dto.source ?? 'manual',
            attributesJson: (dto.attributes ?? {}) as Prisma.InputJsonValue,
            consentStatus: ConsentStatus.UNKNOWN,
          },
          include: {
            groupMemberships: {
              include: { group: { select: { id: true, name: true } } },
            },
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId: userId,
            action: 'contact.created',
            resourceType: 'contact',
            resourceId: created.id,
            ip: ip ?? null,
            metadataJson: { source: created.source },
          },
        });

        return mapContactDto(created);
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ConflictError(
          'A contact with this phone number already exists',
          'CONTACT_EXISTS',
        );
      }
      throw error;
    }
  }

  async listContacts(
    tenantId: string,
    userId: string,
    query: ListContactsQueryDto,
  ): Promise<PaginatedResultDto<ContactDto>> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const where: Prisma.ContactWhereInput = { tenantId };

      if (query.status === 'active') {
        where.deletedAt = null;
      } else if (query.status === 'archived') {
        where.deletedAt = { not: null };
      }

      if (query.consentStatus) {
        where.consentStatus = query.consentStatus;
      }

      if (query.groupId) {
        where.groupMemberships = { some: { groupId: query.groupId } };
      }

      if (query.search) {
        where.OR = [
          { name: { contains: query.search, mode: 'insensitive' } },
          { phoneE164: { contains: query.search, mode: 'insensitive' } },
          { email: { contains: query.search, mode: 'insensitive' } },
        ];
      }

      const skip = (query.page - 1) * query.pageSize;
      const total = await tx.contact.count({ where });
      const rows = await tx.contact.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip,
        take: query.pageSize,
        include: {
          groupMemberships: {
            include: { group: { select: { id: true, name: true } } },
          },
        },
      });

      return {
        items: rows.map(mapContactDto),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
      };
    });
  }

  private async assertContactAccess(
    tx: Prisma.TransactionClient,
    tenantId: string,
    userId: string,
    contactId: string,
    canBrowseAll: boolean,
  ): Promise<void> {
    if (canBrowseAll) return;
    const assigned = await tx.conversation.findFirst({
      where: { tenantId, contactId, assignedUserId: userId },
      select: { id: true },
    });
    if (!assigned) {
      throw new ForbiddenError('You do not have access to this contact');
    }
  }

  async getContactDetails(
    tenantId: string,
    userId: string,
    contactId: string,
    canBrowseAll = true,
  ): Promise<{
    contact: ContactDto;
    consentHistory: ConsentRecordDto[];
    suppression: ContactSuppressionDto;
  }> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      await this.assertContactAccess(tx, tenantId, userId, contactId, canBrowseAll);
      const row = await tx.contact.findFirst({
        where: { id: contactId, tenantId },
        include: {
          groupMemberships: {
            include: { group: { select: { id: true, name: true } } },
          },
          consentRecords: {
            orderBy: CONSENT_RECORD_ORDER_BY,
            take: 100,
          },
        },
      });

      if (!row) {
        throw new NotFoundError('Contact not found');
      }

      const latestMarketing = await tx.consentRecord.findFirst({
        where: {
          tenantId,
          contactId: row.id,
          purpose: { in: [...MARKETING_CONSENT_PURPOSES] },
        },
        orderBy: CONSENT_RECORD_ORDER_BY,
        select: { purpose: true, status: true },
      });
      const latestTransactional = await tx.consentRecord.findFirst({
        where: {
          tenantId,
          contactId: row.id,
          purpose: { in: [...TRANSACTIONAL_CONSENT_PURPOSES] },
        },
        orderBy: CONSENT_RECORD_ORDER_BY,
        select: { purpose: true, status: true },
      });
      const suppressionRecords = [
        ...(latestMarketing ? [latestMarketing] : []),
        ...(latestTransactional ? [latestTransactional] : []),
      ];

      const contact = mapContactDto(row);
      const consentHistory = row.consentRecords.map(mapConsentRecordDto);
      const suppression = this.evaluateSuppression(row.id, row.consentStatus, suppressionRecords);

      return { contact, consentHistory, suppression };
    });
  }

  async updateContact(
    tenantId: string,
    userId: string,
    contactId: string,
    dto: UpdateContactDto,
    ip?: string,
  ): Promise<ContactDto> {
    let phoneE164: string | undefined;
    if (dto.phone !== undefined) {
      const normalized = normalizePhoneE164(dto.phone, dto.defaultCountryCode);
      if (!normalized) {
        throw new ValidationError('Invalid phone number; provide valid E.164 format');
      }
      phoneE164 = normalized;
    }

    try {
      return await this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
        const existing = await tx.contact.findFirst({
          where: { id: contactId, tenantId },
          select: { id: true },
        });
        if (!existing) {
          throw new NotFoundError('Contact not found');
        }

        const updated = await tx.contact.update({
          where: { id: existing.id },
          data: {
            ...(phoneE164 !== undefined ? { phoneE164 } : {}),
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.email !== undefined ? { email: dto.email } : {}),
            ...(dto.source !== undefined ? { source: dto.source } : {}),
            ...(dto.attributes !== undefined
              ? { attributesJson: dto.attributes as Prisma.InputJsonValue }
              : {}),
          },
          include: {
            groupMemberships: {
              include: { group: { select: { id: true, name: true } } },
            },
          },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId: userId,
            action: 'contact.updated',
            resourceType: 'contact',
            resourceId: updated.id,
            ip: ip ?? null,
            metadataJson: { updatedFields: Object.keys(dto) },
          },
        });

        return mapContactDto(updated);
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ConflictError(
          'A contact with this phone number already exists',
          'CONTACT_EXISTS',
        );
      }
      throw error;
    }
  }

  async setArchiveState(
    tenantId: string,
    userId: string,
    contactId: string,
    archived: boolean,
    ip?: string,
  ): Promise<ContactDto> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const existing = await tx.contact.findFirst({
        where: { id: contactId, tenantId },
        select: { id: true, deletedAt: true },
      });
      if (!existing) {
        throw new NotFoundError('Contact not found');
      }

      const updated = await tx.contact.update({
        where: { id: existing.id },
        data: { deletedAt: archived ? new Date() : null },
        include: {
          groupMemberships: {
            include: { group: { select: { id: true, name: true } } },
          },
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId: userId,
          action: archived ? 'contact.archived' : 'contact.restored',
          resourceType: 'contact',
          resourceId: updated.id,
          ip: ip ?? null,
          metadataJson: {},
        },
      });

      return mapContactDto(updated);
    });
  }

  async recordConsent(
    tenantId: string,
    userId: string,
    contactId: string,
    dto: RecordConsentDto,
    ip?: string,
  ): Promise<{
    contact: ContactDto;
    record: ConsentRecordDto;
    idempotent: boolean;
  }> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      // Serialize concurrent consent updates on the same contact row under READ COMMITTED.
      await tx.$queryRaw`
        SELECT id FROM "contacts"
        WHERE id = ${contactId}::uuid AND tenant_id = ${tenantId}::uuid
        FOR UPDATE
      `;

      const contact = await tx.contact.findFirst({
        where: { id: contactId, tenantId },
        include: {
          groupMemberships: {
            include: { group: { select: { id: true, name: true } } },
          },
          consentRecords: {
            where: { purpose: dto.purpose },
            orderBy: CONSENT_RECORD_ORDER_BY,
            take: 1,
          },
        },
      });

      if (!contact) {
        throw new NotFoundError('Contact not found');
      }

      const latest = contact.consentRecords[0];
      const nextEvidence = dto.evidenceRef ?? null;
      const updatesPrimaryConsent = dto.purpose === 'whatsapp_marketing' || dto.purpose === 'all';
      if (
        latest &&
        latest.status === dto.status &&
        (latest.evidenceRef ?? null) === nextEvidence &&
        (!updatesPrimaryConsent || contact.consentStatus === dto.status)
      ) {
        return {
          contact: mapContactDto(contact),
          record: mapConsentRecordDto(latest),
          idempotent: true,
        };
      }

      const capturedAt = dto.capturedAt ? new Date(dto.capturedAt) : new Date();
      const createdRecord = await tx.consentRecord.create({
        data: {
          tenantId,
          contactId: contact.id,
          purpose: dto.purpose,
          status: dto.status,
          source: dto.source,
          capturedAt,
          evidenceRef: nextEvidence,
        },
      });

      const updatedContact = await tx.contact.update({
        where: { id: contact.id },
        data: {
          ...(updatesPrimaryConsent ? { consentStatus: dto.status } : {}),
          lastConsentAt: capturedAt,
          lastConsentSource: dto.source,
        },
        include: {
          groupMemberships: {
            include: { group: { select: { id: true, name: true } } },
          },
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId: userId,
          action:
            dto.status === ConsentStatus.OPTED_IN
              ? 'contact.consent.opted_in'
              : 'contact.consent.opted_out',
          resourceType: 'contact',
          resourceId: contact.id,
          ip: ip ?? null,
          metadataJson: {
            purpose: dto.purpose,
            source: dto.source,
            consentRecordId: createdRecord.id,
          },
        },
      });

      return {
        contact: mapContactDto(updatedContact),
        record: mapConsentRecordDto(createdRecord),
        idempotent: false,
      };
    });
  }

  async listConsentHistory(
    tenantId: string,
    userId: string,
    contactId: string,
    canBrowseAll = true,
  ): Promise<ConsentRecordDto[]> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      await this.assertContactAccess(tx, tenantId, userId, contactId, canBrowseAll);
      const contact = await tx.contact.findFirst({
        where: { id: contactId, tenantId },
        select: { id: true },
      });
      if (!contact) {
        throw new NotFoundError('Contact not found');
      }

      const records = await tx.consentRecord.findMany({
        where: { tenantId, contactId },
        orderBy: [{ capturedAt: 'desc' }, { createdAt: 'desc' }],
      });

      return records.map(mapConsentRecordDto);
    });
  }

  evaluateSuppression(
    contactId: string,
    consentStatus: ConsentStatus,
    records: Array<{ purpose: string; status: ConsentStatus }> = [],
  ): ContactSuppressionDto {
    const marketingStatus = resolveEffectiveMarketingConsent(consentStatus, records);
    const transactionalStatus = resolveEffectiveTransactionalConsent(records);

    const marketingAllowed = marketingStatus === ConsentStatus.OPTED_IN;
    const transactionalAllowed = transactionalStatus
      ? transactionalStatus !== ConsentStatus.OPTED_OUT
      : true;

    let reason: string;
    if (!marketingAllowed && !transactionalAllowed) {
      reason = 'Contact has opted out of both marketing and transactional/utility messaging.';
    } else if (!marketingAllowed && marketingStatus === ConsentStatus.OPTED_OUT) {
      reason =
        'Marketing sends are suppressed due to marketing opt-out; transactional/utility messages remain permitted unless separately opted out.';
    } else if (!marketingAllowed) {
      reason =
        'Consent is UNKNOWN: marketing sends require explicit opt-in; transactional/utility replies remain permitted within applicable Meta policy.';
    } else {
      reason = 'Contact has explicit opt-in consent.';
    }

    return {
      contactId,
      consentStatus,
      marketingAllowed,
      transactionalAllowed,
      reason,
    };
  }

  async checkSuppression(
    tenantId: string,
    userId: string,
    contactId: string,
    canBrowseAll = true,
  ): Promise<ContactSuppressionDto> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      await this.assertContactAccess(tx, tenantId, userId, contactId, canBrowseAll);
      const contact = await tx.contact.findFirst({
        where: { id: contactId, tenantId },
        select: {
          id: true,
          consentStatus: true,
        },
      });
      if (!contact) {
        throw new NotFoundError('Contact not found');
      }
      const latestMarketing = await tx.consentRecord.findFirst({
        where: {
          tenantId,
          contactId,
          purpose: { in: [...MARKETING_CONSENT_PURPOSES] },
        },
        orderBy: CONSENT_RECORD_ORDER_BY,
        select: { purpose: true, status: true },
      });
      const latestTransactional = await tx.consentRecord.findFirst({
        where: {
          tenantId,
          contactId,
          purpose: { in: [...TRANSACTIONAL_CONSENT_PURPOSES] },
        },
        orderBy: CONSENT_RECORD_ORDER_BY,
        select: { purpose: true, status: true },
      });
      const records = [
        ...(latestMarketing ? [latestMarketing] : []),
        ...(latestTransactional ? [latestTransactional] : []),
      ];
      return this.evaluateSuppression(contact.id, contact.consentStatus, records);
    });
  }

  async importContactsCsv(
    tenantId: string,
    userId: string,
    dto: ImportContactsCsvDto,
    ip?: string,
  ): Promise<ContactImportResultDto> {
    const parsed = parseContactsCsv(dto.csvText);
    if (parsed.headers.length === 0 || parsed.rows.length === 0) {
      throw new ValidationError('CSV must include a header row and at least one contact row');
    }
    if (parsed.exceededLimit) {
      throw new ValidationError('CSV import exceeds the maximum of 2000 rows per batch');
    }

    const errors: ContactImportErrorItem[] = [];
    const seenPhones = new Set<string>();
    const candidateRows: Array<{
      rowNumber: number;
      phoneE164: string;
      name: string | null;
      email: string | null;
      attributes: Record<string, string>;
    }> = [];
    const preview: ContactImportResultDto['preview'] = [];

    for (const row of parsed.rows) {
      const phoneE164 = normalizePhoneE164(row.phone, dto.defaultCountryCode);
      if (!phoneE164) {
        errors.push({
          row: row.rowNumber,
          phone: row.phone,
          code: 'INVALID_PHONE',
          message: 'Phone number could not be normalized to valid E.164 format',
        });
        preview.push({
          row: row.rowNumber,
          phoneE164: row.phone,
          name: row.name,
          email: row.email,
          status: 'invalid',
        });
        continue;
      }

      if (row.email && !SIMPLE_EMAIL_REGEX.test(row.email)) {
        errors.push({
          row: row.rowNumber,
          phone: phoneE164,
          code: 'INVALID_EMAIL',
          message: 'Email address format is invalid',
        });
        preview.push({
          row: row.rowNumber,
          phoneE164,
          name: row.name,
          email: row.email,
          status: 'invalid',
        });
        continue;
      }

      if (seenPhones.has(phoneE164)) {
        preview.push({
          row: row.rowNumber,
          phoneE164,
          name: row.name,
          email: row.email,
          status: 'duplicate_in_file',
        });
        continue;
      }

      seenPhones.add(phoneE164);
      candidateRows.push({
        rowNumber: row.rowNumber,
        phoneE164,
        name: row.name,
        email: row.email,
        attributes: row.attributes,
      });
    }

    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const existingPhones = new Set<string>();
      if (candidateRows.length > 0) {
        const existing = await tx.contact.findMany({
          where: {
            tenantId,
            phoneE164: { in: candidateRows.map((r) => r.phoneE164) },
          },
          select: { phoneE164: true },
        });
        for (const row of existing) {
          existingPhones.add(row.phoneE164);
        }
      }

      const toInsert: typeof candidateRows = [];
      let duplicateExistingCount = 0;

      for (const candidate of candidateRows) {
        if (existingPhones.has(candidate.phoneE164)) {
          duplicateExistingCount += 1;
          preview.push({
            row: candidate.rowNumber,
            phoneE164: candidate.phoneE164,
            name: candidate.name,
            email: candidate.email,
            status: 'duplicate_existing',
          });
        } else {
          toInsert.push(candidate);
          preview.push({
            row: candidate.rowNumber,
            phoneE164: candidate.phoneE164,
            name: candidate.name,
            email: candidate.email,
            status: 'ready',
          });
        }
      }

      preview.sort((a, b) => a.row - b.row);

      let createdCount = 0;
      if (!dto.dryRun && toInsert.length > 0) {
        const result = await tx.contact.createMany({
          data: toInsert.map((item) => ({
            tenantId,
            phoneE164: item.phoneE164,
            name: item.name,
            email: item.email,
            source: dto.source,
            attributesJson: item.attributes as Prisma.InputJsonValue,
            consentStatus: ConsentStatus.UNKNOWN,
          })),
          skipDuplicates: true,
        });
        createdCount = result.count;

        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId: userId,
            action: 'contact.csv_imported',
            resourceType: 'contact',
            ip: ip ?? null,
            metadataJson: {
              totalRows: parsed.rows.length,
              createdCount,
              duplicateExistingCount,
              errorCount: errors.length,
              source: dto.source,
            },
          },
        });
      }

      const duplicateInFileCount = parsed.rows.length - errors.length - candidateRows.length;

      return {
        dryRun: dto.dryRun,
        totalRows: parsed.rows.length,
        validRows: toInsert.length,
        createdCount,
        duplicateInFileCount,
        duplicateExistingCount,
        errorCount: errors.length,
        errors: errors.slice(0, 100),
        preview: preview.slice(0, 100),
      };
    });
  }

  async exportContactsCsv(
    tenantId: string,
    userId: string,
    query: ListContactsQueryDto,
    ip?: string,
  ): Promise<string> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const where: Prisma.ContactWhereInput = { tenantId };
      if (query.status === 'active') {
        where.deletedAt = null;
      } else if (query.status === 'archived') {
        where.deletedAt = { not: null };
      }
      if (query.consentStatus) {
        where.consentStatus = query.consentStatus;
      }
      if (query.groupId) {
        where.groupMemberships = { some: { groupId: query.groupId } };
      }

      const rows = await tx.contact.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take: 10_000,
        select: {
          phoneE164: true,
          name: true,
          email: true,
          consentStatus: true,
          source: true,
          createdAt: true,
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId: userId,
          action: 'contact.exported',
          resourceType: 'contact',
          ip: ip ?? null,
          metadataJson: { exportedCount: rows.length },
        },
      });

      return serializeContactsToCsv(
        rows.map((r) => ({
          ...r,
          createdAt: r.createdAt.toISOString(),
        })),
      );
    });
  }

  async bulkRecordConsent(
    tenantId: string,
    userId: string,
    dto: BulkRecordConsentDto,
    ip?: string,
  ): Promise<{ updatedCount: number; status: 'OPTED_IN' | 'OPTED_OUT' }> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const uniqueIds = Array.from(new Set(dto.contactIds));
      const contacts = await tx.contact.findMany({
        where: {
          tenantId,
          id: { in: uniqueIds },
          deletedAt: null,
        },
        select: { id: true },
      });

      if (contacts.length === 0) {
        return { updatedCount: 0, status: dto.status };
      }

      const targetIds = contacts.map((c) => c.id);
      const capturedAt = new Date();
      const updatesPrimaryConsent = dto.purpose === 'whatsapp_marketing' || dto.purpose === 'all';

      await tx.consentRecord.createMany({
        data: targetIds.map((contactId) => ({
          tenantId,
          contactId,
          purpose: dto.purpose,
          status: dto.status,
          source: dto.source,
          capturedAt,
          evidenceRef: dto.evidenceRef ?? null,
        })),
      });

      await tx.contact.updateMany({
        where: { tenantId, id: { in: targetIds } },
        data: {
          ...(updatesPrimaryConsent ? { consentStatus: dto.status } : {}),
          lastConsentAt: capturedAt,
          lastConsentSource: dto.source,
        },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId: userId,
          action: 'contact.consent_bulk_updated',
          resourceType: 'contact',
          ip: ip ?? null,
          metadataJson: {
            updatedCount: targetIds.length,
            status: dto.status,
            purpose: dto.purpose,
            source: dto.source,
          },
        },
      });

      return { updatedCount: targetIds.length, status: dto.status };
    });
  }
}
