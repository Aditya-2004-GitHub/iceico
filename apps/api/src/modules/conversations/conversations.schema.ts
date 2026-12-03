import { z } from 'zod';

export const conversationIdParamSchema = z.object({
  conversationId: z.string().uuid('Invalid conversationId UUID'),
});

export const listConversationsQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  status: z.enum(['ALL', 'OPEN', 'PENDING', 'RESOLVED', 'CLOSED']).default('ALL'),
  assignment: z.enum(['all', 'mine', 'unassigned', 'assigned']).default('all'),
  assignedUserId: z.string().uuid().optional(),
  unreadOnly: z.coerce.boolean().default(false),
  cursor: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const listConversationMessagesQuerySchema = z.object({
  cursor: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const assignConversationSchema = z.object({
  assignedUserId: z.string().uuid('assignedUserId must be a valid UUID').nullable(),
});

export const updateConversationStatusSchema = z.object({
  status: z.enum(['OPEN', 'PENDING', 'RESOLVED', 'CLOSED']),
});

export type ListConversationsQueryDto = z.infer<typeof listConversationsQuerySchema>;
export type ListConversationMessagesQueryDto = z.infer<typeof listConversationMessagesQuerySchema>;
export type AssignConversationDto = z.infer<typeof assignConversationSchema>;
export type UpdateConversationStatusDto = z.infer<typeof updateConversationStatusSchema>;
