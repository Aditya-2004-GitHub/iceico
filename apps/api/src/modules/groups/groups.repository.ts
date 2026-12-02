import { type DatabaseService, Prisma } from '@whatsapp-saas/database';
import type { ContactDto, ContactGroupDto, PaginatedResultDto } from '@whatsapp-saas/shared-types';
import { ConflictError, NotFoundError, ValidationError } from '../../common/errors/app-error.js';
import type {
  AddGroupMembersDto,
  CreateGroupDto,
  ListGroupMembersQueryDto,
  ListGroupsQueryDto,
  UpdateGroupDto,
} from './groups.schema.js';

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

function mapGroupDto(row: {
  id: string;
  name: string;
  description: string | null;
  archivedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  _count: { members: number };
}): ContactGroupDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    memberCount: row._count.members,
    archived: row.archivedAt !== null,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class GroupsRepository {
  constructor(private readonly db: DatabaseService) {}

  async createGroup(
    tenantId: string,
    userId: string,
    dto: CreateGroupDto,
    ip?: string,
  ): Promise<ContactGroupDto> {
    try {
      return await this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
        const created = await tx.contactGroup.create({
          data: {
            tenantId,
            name: dto.name,
            description: dto.description ?? null,
          },
          include: { _count: { select: { members: true } } },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId: userId,
            action: 'contact_group.created',
            resourceType: 'contact_group',
            resourceId: created.id,
            ip: ip ?? null,
            metadataJson: { name: created.name },
          },
        });

        return mapGroupDto(created);
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ConflictError('A group with this name already exists', 'GROUP_EXISTS');
      }
      throw error;
    }
  }

  async listGroups(
    tenantId: string,
    userId: string,
    query: ListGroupsQueryDto,
  ): Promise<PaginatedResultDto<ContactGroupDto>> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const where: Prisma.ContactGroupWhereInput = { tenantId };
      if (query.status === 'active') {
        where.archivedAt = null;
      } else if (query.status === 'archived') {
        where.archivedAt = { not: null };
      }

      if (query.search) {
        where.name = { contains: query.search, mode: 'insensitive' };
      }

      const skip = (query.page - 1) * query.pageSize;
      const [total, rows] = await Promise.all([
        tx.contactGroup.count({ where }),
        tx.contactGroup.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          skip,
          take: query.pageSize,
          include: { _count: { select: { members: true } } },
        }),
      ]);

      return {
        items: rows.map(mapGroupDto),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
      };
    });
  }

  async getGroup(tenantId: string, userId: string, groupId: string): Promise<ContactGroupDto> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const row = await tx.contactGroup.findFirst({
        where: { id: groupId, tenantId },
        include: { _count: { select: { members: true } } },
      });
      if (!row) {
        throw new NotFoundError('Contact group not found');
      }
      return mapGroupDto(row);
    });
  }

  async updateGroup(
    tenantId: string,
    userId: string,
    groupId: string,
    dto: UpdateGroupDto,
    ip?: string,
  ): Promise<ContactGroupDto> {
    try {
      return await this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
        const existing = await tx.contactGroup.findFirst({
          where: { id: groupId, tenantId },
          select: { id: true },
        });
        if (!existing) {
          throw new NotFoundError('Contact group not found');
        }

        const updated = await tx.contactGroup.update({
          where: { id: existing.id },
          data: {
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.description !== undefined ? { description: dto.description } : {}),
          },
          include: { _count: { select: { members: true } } },
        });

        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId: userId,
            action: 'contact_group.updated',
            resourceType: 'contact_group',
            resourceId: updated.id,
            ip: ip ?? null,
            metadataJson: { updatedFields: Object.keys(dto) },
          },
        });

        return mapGroupDto(updated);
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ConflictError('A group with this name already exists', 'GROUP_EXISTS');
      }
      throw error;
    }
  }

  async setArchiveState(
    tenantId: string,
    userId: string,
    groupId: string,
    archived: boolean,
    ip?: string,
  ): Promise<ContactGroupDto> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const existing = await tx.contactGroup.findFirst({
        where: { id: groupId, tenantId },
        select: { id: true },
      });
      if (!existing) {
        throw new NotFoundError('Contact group not found');
      }

      const updated = await tx.contactGroup.update({
        where: { id: existing.id },
        data: { archivedAt: archived ? new Date() : null },
        include: { _count: { select: { members: true } } },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId: userId,
          action: archived ? 'contact_group.archived' : 'contact_group.restored',
          resourceType: 'contact_group',
          resourceId: updated.id,
          ip: ip ?? null,
          metadataJson: {},
        },
      });

      return mapGroupDto(updated);
    });
  }

  async addMembers(
    tenantId: string,
    userId: string,
    groupId: string,
    dto: AddGroupMembersDto,
    ip?: string,
  ): Promise<{ groupId: string; addedCount: number; memberCount: number }> {
    const uniqueIds = Array.from(new Set(dto.contactIds));

    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const group = await tx.contactGroup.findFirst({
        where: { id: groupId, tenantId },
        select: { id: true, archivedAt: true },
      });
      if (!group) {
        throw new NotFoundError('Contact group not found');
      }
      if (group.archivedAt !== null) {
        throw new ValidationError('Cannot add contacts to an archived group');
      }

      const contacts = await tx.contact.findMany({
        where: {
          tenantId,
          id: { in: uniqueIds },
        },
        select: { id: true },
      });

      if (contacts.length !== uniqueIds.length) {
        throw new NotFoundError('One or more contacts were not found in this workspace');
      }

      const created = await tx.contactGroupMember.createMany({
        data: uniqueIds.map((contactId) => ({
          tenantId,
          groupId: group.id,
          contactId,
        })),
        skipDuplicates: true,
      });

      const memberCount = await tx.contactGroupMember.count({
        where: { tenantId, groupId: group.id },
      });

      await tx.auditLog.create({
        data: {
          tenantId,
          actorUserId: userId,
          action: 'contact_group.members_added',
          resourceType: 'contact_group',
          resourceId: group.id,
          ip: ip ?? null,
          metadataJson: { requestedCount: uniqueIds.length, addedCount: created.count },
        },
      });

      return {
        groupId: group.id,
        addedCount: created.count,
        memberCount,
      };
    });
  }

  async removeMember(
    tenantId: string,
    userId: string,
    groupId: string,
    contactId: string,
    ip?: string,
  ): Promise<{ groupId: string; contactId: string; removed: boolean; memberCount: number }> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const group = await tx.contactGroup.findFirst({
        where: { id: groupId, tenantId },
        select: { id: true },
      });
      if (!group) {
        throw new NotFoundError('Contact group not found');
      }

      const deleted = await tx.contactGroupMember.deleteMany({
        where: { tenantId, groupId: group.id, contactId },
      });

      const memberCount = await tx.contactGroupMember.count({
        where: { tenantId, groupId: group.id },
      });

      if (deleted.count > 0) {
        await tx.auditLog.create({
          data: {
            tenantId,
            actorUserId: userId,
            action: 'contact_group.member_removed',
            resourceType: 'contact_group',
            resourceId: group.id,
            ip: ip ?? null,
            metadataJson: { contactId },
          },
        });
      }

      return {
        groupId: group.id,
        contactId,
        removed: deleted.count > 0,
        memberCount,
      };
    });
  }

  async listMembers(
    tenantId: string,
    userId: string,
    groupId: string,
    query: ListGroupMembersQueryDto,
  ): Promise<PaginatedResultDto<ContactDto>> {
    return this.db.withTenantAndUserContext(tenantId, userId, async (tx) => {
      const group = await tx.contactGroup.findFirst({
        where: { id: groupId, tenantId },
        select: { id: true },
      });
      if (!group) {
        throw new NotFoundError('Contact group not found');
      }

      const where: Prisma.ContactGroupMemberWhereInput = { tenantId, groupId: group.id };
      const skip = (query.page - 1) * query.pageSize;

      const [total, memberships] = await Promise.all([
        tx.contactGroupMember.count({ where }),
        tx.contactGroupMember.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { contactId: 'asc' }],
          skip,
          take: query.pageSize,
          include: {
            contact: {
              include: {
                groupMemberships: {
                  include: { group: { select: { id: true, name: true } } },
                },
              },
            },
          },
        }),
      ]);

      const items: ContactDto[] = memberships.map((m) => ({
        id: m.contact.id,
        phoneE164: m.contact.phoneE164,
        name: m.contact.name,
        email: m.contact.email,
        source: m.contact.source,
        attributes:
          typeof m.contact.attributesJson === 'object' &&
          m.contact.attributesJson !== null &&
          !Array.isArray(m.contact.attributesJson)
            ? (m.contact.attributesJson as Record<string, string | number | boolean | null>)
            : {},
        consentStatus: m.contact.consentStatus,
        lastConsentAt: m.contact.lastConsentAt ? m.contact.lastConsentAt.toISOString() : null,
        lastConsentSource: m.contact.lastConsentSource,
        archived: m.contact.deletedAt !== null,
        deletedAt: m.contact.deletedAt ? m.contact.deletedAt.toISOString() : null,
        groups: m.contact.groupMemberships.map((gm) => ({
          id: gm.group.id,
          name: gm.group.name,
        })),
        createdAt: m.contact.createdAt.toISOString(),
        updatedAt: m.contact.updatedAt.toISOString(),
      }));

      return {
        items,
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.max(1, Math.ceil(total / query.pageSize)),
      };
    });
  }
}
