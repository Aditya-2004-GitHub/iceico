import { z } from 'zod';

const attributeValueSchema = z.union([z.string().max(500), z.number(), z.boolean(), z.null()]);

export const contactIdParamSchema = z.object({
  contactId: z.string().uuid('Invalid contactId'),
});

export const createContactSchema = z.object({
  phone: z.string().min(4).max(32),
  defaultCountryCode: z
    .string()
    .regex(/^\+?\d{1,4}$/)
    .optional(),
  name: z.string().trim().min(1).max(160).optional().nullable(),
  email: z.string().trim().email().max(255).optional().nullable(),
  source: z.string().trim().min(1).max(80).optional(),
  attributes: z.record(z.string().min(1).max(64), attributeValueSchema).optional(),
});

export const updateContactSchema = z.object({
  phone: z.string().min(4).max(32).optional(),
  defaultCountryCode: z
    .string()
    .regex(/^\+?\d{1,4}$/)
    .optional(),
  name: z.string().trim().min(1).max(160).optional().nullable(),
  email: z.string().trim().email().max(255).optional().nullable(),
  source: z.string().trim().min(1).max(80).optional(),
  attributes: z.record(z.string().min(1).max(64), attributeValueSchema).optional(),
});

export const listContactsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(120).optional(),
  status: z.enum(['active', 'archived', 'all']).default('active'),
  consentStatus: z.enum(['UNKNOWN', 'OPTED_IN', 'OPTED_OUT']).optional(),
  groupId: z.string().uuid().optional(),
});

export const recordConsentSchema = z.object({
  status: z.enum(['OPTED_IN', 'OPTED_OUT']),
  purpose: z.string().trim().min(2).max(80).default('whatsapp_marketing'),
  source: z.string().trim().min(2).max(120),
  evidenceRef: z.string().trim().max(255).optional().nullable(),
  capturedAt: z.string().datetime().optional(),
});

export const importContactsCsvSchema = z.object({
  csvText: z.string().min(1).max(2_000_000),
  defaultCountryCode: z
    .string()
    .regex(/^\+?\d{1,4}$/)
    .optional(),
  dryRun: z.boolean().default(true),
  source: z.string().trim().min(1).max(80).default('csv_import'),
});

export type CreateContactDto = z.infer<typeof createContactSchema>;
export type UpdateContactDto = z.infer<typeof updateContactSchema>;
export type ListContactsQueryDto = z.infer<typeof listContactsQuerySchema>;
export type RecordConsentDto = z.infer<typeof recordConsentSchema>;
export type ImportContactsCsvDto = z.infer<typeof importContactsCsvSchema>;
