import { z } from 'zod';

export const listTenantsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(120).optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED', 'DELETED']).optional(),
  sortBy: z.enum(['createdAt', 'updatedAt', 'name', 'status']).default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
});

export const tenantIdParamSchema = z.object({
  tenantId: z.string().uuid('Invalid tenantId UUID'),
});

export const updateTenantStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'SUSPENDED']),
  reason: z
    .string()
    .trim()
    .min(5, 'Audit reason must be at least 5 characters')
    .max(500, 'Audit reason must not exceed 500 characters'),
});

export const listMembershipsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['INVITED', 'ACTIVE', 'SUSPENDED']).optional(),
});

export const membershipIdParamSchema = z.object({
  tenantId: z.string().uuid('Invalid tenantId UUID'),
  membershipId: z.string().uuid('Invalid membershipId UUID'),
});

export const updateMembershipStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'SUSPENDED']),
  reason: z
    .string()
    .trim()
    .min(5, 'Audit reason must be at least 5 characters')
    .max(500, 'Audit reason must not exceed 500 characters'),
});

export const removeMembershipSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, 'Audit reason must be at least 5 characters')
    .max(500, 'Audit reason must not exceed 500 characters'),
});

export type ListTenantsQueryDto = z.infer<typeof listTenantsQuerySchema>;
export type TenantIdParamDto = z.infer<typeof tenantIdParamSchema>;
export type UpdateTenantStatusDto = z.infer<typeof updateTenantStatusSchema>;
export type ListMembershipsQueryDto = z.infer<typeof listMembershipsQuerySchema>;
export type MembershipIdParamDto = z.infer<typeof membershipIdParamSchema>;
export type UpdateMembershipStatusDto = z.infer<typeof updateMembershipStatusSchema>;
export type RemoveMembershipDto = z.infer<typeof removeMembershipSchema>;
