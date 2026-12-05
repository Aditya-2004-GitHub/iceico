import { z } from 'zod';

export const campaignIdParamSchema = z.object({
  campaignId: z.string().uuid('Invalid campaignId'),
});

export const createCampaignSchema = z.object({
  name: z.string().trim().min(1, 'Campaign name is required').max(160),
  description: z.string().trim().max(500).nullable().optional(),
  campaignType: z.enum(['BROADCAST', 'SCHEDULED']).default('BROADCAST'),
  templateId: z.string().uuid('Invalid templateId').nullable().optional(),
  scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

export const updateCampaignSchema = z
  .object({
    name: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    campaignType: z.enum(['BROADCAST', 'SCHEDULED']).optional(),
    templateId: z.string().uuid('Invalid templateId').nullable().optional(),
    scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    status: z.enum(['DRAFT', 'SCHEDULED', 'CANCELLED']).optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: 'At least one field must be provided for update',
  });

export const listCampaignsQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  status: z
    .enum([
      'ALL',
      'DRAFT',
      'SCHEDULED',
      'QUEUED',
      'RUNNING',
      'PAUSED',
      'COMPLETED',
      'CANCELLED',
      'FAILED',
    ])
    .default('ALL'),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const listCampaignRecipientsQuerySchema = z.object({
  status: z
    .enum([
      'ALL',
      'PENDING',
      'QUEUED',
      'PROCESSING',
      'SENT',
      'DELIVERED',
      'READ',
      'FAILED',
      'SKIPPED',
      'UNKNOWN',
      'CANCELLED',
    ])
    .default('ALL'),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const listCampaignExclusionsQuerySchema = z.object({
  reason: z
    .enum(['ALL', 'INVALID_PHONE', 'ARCHIVED_CONTACT', 'CONSENT_OPTED_OUT', 'CONSENT_UNKNOWN'])
    .default('ALL'),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const audienceSelectionSchema = z.object({
  groupIds: z
    .array(z.string().uuid('Invalid groupId'))
    .min(1, 'At least one contact group is required')
    .max(50, 'At most 50 contact groups can be selected'),
  filters: z
    .object({
      consentStatus: z.enum(['OPTED_IN', 'OPTED_OUT', 'UNKNOWN']).optional(),
      search: z.string().trim().max(120).optional(),
      source: z.string().trim().max(80).optional(),
    })
    .optional(),
  batchSize: z.coerce.number().int().min(10).max(500).default(100),
});

export const dispatchCampaignSchema = z.object({
  batchSize: z.coerce.number().int().min(10).max(500).default(100),
});

export type CreateCampaignDto = z.infer<typeof createCampaignSchema>;
export type UpdateCampaignDto = z.infer<typeof updateCampaignSchema>;
export type ListCampaignsQueryDto = z.infer<typeof listCampaignsQuerySchema>;
export type ListCampaignRecipientsQueryDto = z.infer<typeof listCampaignRecipientsQuerySchema>;
export type ListCampaignExclusionsQueryDto = z.infer<typeof listCampaignExclusionsQuerySchema>;
export type AudienceSelectionDto = z.infer<typeof audienceSelectionSchema>;
export type DispatchCampaignDto = z.infer<typeof dispatchCampaignSchema>;
