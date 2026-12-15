import { z } from 'zod';

export const messagePurposeSchema = z.enum([
  'whatsapp_marketing',
  'whatsapp_transactional',
  'whatsapp_utility',
]);

export const messageIdParamSchema = z.object({
  messageId: z.string().uuid('Invalid messageId'),
});

export const contactMessagesParamSchema = z.object({
  contactId: z.string().uuid('Invalid contactId'),
});

export const sendTextMessageSchema = z.object({
  contactId: z.string().uuid('Invalid contactId'),
  phoneNumberId: z.string().uuid('Invalid phoneNumberId').optional(),
  body: z.string().trim().min(1, 'Message body is required').max(4096),
  previewUrl: z.boolean().optional().default(false),
  purpose: messagePurposeSchema.default('whatsapp_transactional'),
  replyToMessageId: z.string().uuid('Invalid replyToMessageId').optional(),
  idempotencyKey: z.string().trim().min(1).max(190).optional(),
});

export const sendTemplateMessageSchema = z.object({
  contactId: z.string().uuid('Invalid contactId'),
  phoneNumberId: z.string().uuid('Invalid phoneNumberId').optional(),
  templateId: z.string().uuid('Invalid templateId'),
  headerMediaAssetId: z.string().uuid('Invalid headerMediaAssetId').optional(),
  carouselCardMediaAssetIds: z
    .array(z.string().uuid('Invalid carouselCardMediaAssetId'))
    .max(10)
    .optional(),
  components: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
  purpose: messagePurposeSchema.optional(),
  replyToMessageId: z.string().uuid('Invalid replyToMessageId').optional(),
  idempotencyKey: z.string().trim().min(1).max(190).optional(),
});

export const sendMediaMessageSchema = z.object({
  contactId: z.string().uuid('Invalid contactId'),
  phoneNumberId: z.string().uuid('Invalid phoneNumberId').optional(),
  mediaAssetId: z.string().uuid('Invalid mediaAssetId'),
  caption: z.string().trim().max(1024, 'Caption must be at most 1024 characters').optional(),
  purpose: messagePurposeSchema.default('whatsapp_transactional'),
  replyToMessageId: z.string().uuid('Invalid replyToMessageId').optional(),
  idempotencyKey: z.string().trim().min(1).max(190).optional(),
});

export const listMessagesQuerySchema = z.object({
  cursor: z.string().uuid('Invalid cursor').optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  direction: z.enum(['INBOUND', 'OUTBOUND']).optional(),
  status: z
    .enum([
      'QUEUED',
      'PROCESSING',
      'ACCEPTED',
      'SENT',
      'DELIVERED',
      'READ',
      'FAILED',
      'CANCELLED',
      'UNKNOWN',
    ])
    .optional(),
  type: z
    .enum(['TEXT', 'TEMPLATE', 'IMAGE', 'VIDEO', 'DOCUMENT', 'AUDIO', 'INTERACTIVE', 'UNKNOWN'])
    .optional(),
  contactId: z.string().uuid('Invalid contactId').optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
});

export type SendTextMessageDto = z.infer<typeof sendTextMessageSchema>;
export type SendTemplateMessageDto = z.infer<typeof sendTemplateMessageSchema>;
export type SendMediaMessageDto = z.infer<typeof sendMediaMessageSchema>;
export type ListMessagesQueryDto = z.infer<typeof listMessagesQuerySchema>;
