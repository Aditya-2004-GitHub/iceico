import { z } from 'zod';

export const membershipIdParamSchema = z.object({
  membershipId: z.string().uuid('Invalid membershipId'),
});

export const invitationIdParamSchema = z.object({
  invitationId: z.string().uuid('Invalid invitationId'),
});

export const inviteMemberSchema = z.object({
  email: z.string().trim().email('Valid email address is required').max(255),
  name: z.string().trim().min(1).max(160).optional(),
  roleId: z.string().uuid('Invalid roleId'),
});

export const updateMemberRoleSchema = z.object({
  roleId: z.string().uuid('Invalid roleId'),
});

export const inspectInvitationQuerySchema = z.object({
  token: z.string().trim().min(16, 'Invalid invitation token').max(256),
});

export const acceptInvitationSchema = z.object({
  token: z.string().trim().min(16, 'Invalid invitation token').max(256),
  name: z.string().trim().min(2, 'Full name must be at least 2 characters').max(160).optional(),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128).optional(),
});

export type InviteMemberDto = z.infer<typeof inviteMemberSchema>;
export type UpdateMemberRoleDto = z.infer<typeof updateMemberRoleSchema>;
export type AcceptInvitationDto = z.infer<typeof acceptInvitationSchema>;
