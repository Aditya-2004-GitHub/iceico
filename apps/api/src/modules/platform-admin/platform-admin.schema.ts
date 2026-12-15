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

export const addTenantOwnerSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Full name must be at least 2 characters')
    .max(160, 'Full name must not exceed 160 characters'),
  email: z
    .string()
    .trim()
    .email('Please enter a valid email address')
    .max(255, 'Email address must not exceed 255 characters'),
  mobileNumber: z
    .string()
    .trim()
    .max(32, 'Mobile number must not exceed 32 characters')
    .regex(/^\+?[0-9\s\-()]{7,20}$/, 'Please enter a valid mobile number')
    .optional()
    .or(z.literal('')),
  accountStatus: z.enum(['ACTIVE', 'PENDING_VERIFICATION']).default('ACTIVE'),
  reason: z
    .string()
    .trim()
    .min(5, 'Audit reason must be at least 5 characters')
    .max(500, 'Audit reason must not exceed 500 characters'),
});

export const transferOwnershipSchema = z.object({
  fromMembershipId: z.string().uuid('Invalid current owner membership ID'),
  toUserEmail: z
    .string()
    .trim()
    .email('Please enter a valid email address for the new owner')
    .max(255),
  previousOwnerAction: z.enum(['DEMOTE_TO_AGENT', 'REMOVE']).default('DEMOTE_TO_AGENT'),
  reason: z
    .string()
    .trim()
    .min(5, 'Audit reason must be at least 5 characters')
    .max(500, 'Audit reason must not exceed 500 characters'),
});

export const createTenantSchema = z.object({
  businessName: z
    .string()
    .trim()
    .min(2, 'Business name must be at least 2 characters')
    .max(160, 'Business name must not exceed 160 characters'),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(2, 'Workspace slug must be at least 2 characters')
    .max(80, 'Workspace slug must not exceed 80 characters')
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must use lowercase letters, numbers, and hyphens'),
  planCode: z.enum(['starter', 'growth']).default('starter'),
  timezone: z.string().trim().min(1).max(64).default('Asia/Kolkata'),
  ownerName: z
    .string()
    .trim()
    .min(2, 'Owner full name must be at least 2 characters')
    .max(160, 'Owner full name must not exceed 160 characters'),
  ownerEmail: z
    .string()
    .trim()
    .email('Please enter a valid owner email address')
    .max(255, 'Email address must not exceed 255 characters'),
  reason: z
    .string()
    .trim()
    .min(5, 'Audit reason must be at least 5 characters')
    .max(500, 'Audit reason must not exceed 500 characters'),
});

export const deleteTenantSchema = z.object({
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
export type AddTenantOwnerDto = z.infer<typeof addTenantOwnerSchema>;
export type TransferOwnershipDto = z.infer<typeof transferOwnershipSchema>;
export type CreateTenantDto = z.infer<typeof createTenantSchema>;
export type DeleteTenantDto = z.infer<typeof deleteTenantSchema>;
