import { z } from 'zod';

export const groupIdParamSchema = z.object({
  groupId: z.string().uuid('Invalid groupId'),
});

export const groupMemberParamSchema = z.object({
  groupId: z.string().uuid('Invalid groupId'),
  contactId: z.string().uuid('Invalid contactId'),
});

export const createGroupSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(255).optional().nullable(),
});

export const updateGroupSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(255).optional().nullable(),
});

export const listGroupsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['active', 'archived', 'all']).default('active'),
  search: z.string().trim().max(120).optional(),
});

export const addGroupMembersSchema = z.object({
  contactIds: z.array(z.string().uuid('Invalid contactId')).min(1).max(200),
});

export const listGroupMembersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export type CreateGroupDto = z.infer<typeof createGroupSchema>;
export type UpdateGroupDto = z.infer<typeof updateGroupSchema>;
export type ListGroupsQueryDto = z.infer<typeof listGroupsQuerySchema>;
export type AddGroupMembersDto = z.infer<typeof addGroupMembersSchema>;
export type ListGroupMembersQueryDto = z.infer<typeof listGroupMembersQuerySchema>;
