import { z } from 'zod';

export const listTemplatesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  wabaId: z.string().uuid().optional(),
  language: z.string().trim().max(32).optional(),
  category: z.string().trim().max(64).optional(),
  status: z.enum(['DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED']).optional(),
  search: z.string().trim().max(120).optional(),
});

export const syncTemplatesSchema = z.object({
  wabaId: z.string().uuid('Invalid wabaId').optional(),
});

export type ListTemplatesQueryDto = z.infer<typeof listTemplatesQuerySchema>;
export type SyncTemplatesDto = z.infer<typeof syncTemplatesSchema>;
