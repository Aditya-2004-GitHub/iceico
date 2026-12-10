import { z } from 'zod';

const attributeValueSchema = z.union([z.string().max(500), z.number(), z.boolean(), z.null()]);

export const contactIdParamSchema = z.object({
  contactId: z.string().uuid('Invalid contactId'),
});

export const createContactSchema = z.object({
  phone: z
    .string()
    .trim()
    .min(4, 'Phone number must be at least 4 characters')
    .max(32, 'Phone number must be at most 32 characters'),
  defaultCountryCode: z
    .string()
    .trim()
    .regex(/^\+?\d{1,4}$/, 'Country code must be 1 to 4 digits (e.g. +91)')
    .optional(),
  name: z.string().trim().min(1).max(160).optional().nullable(),
  email: z.string().trim().email('Invalid email address').max(255).optional().nullable(),
  source: z.string().trim().min(1).max(80).optional(),
  attributes: z.record(z.string().min(1).max(64), attributeValueSchema).optional(),
});

export const updateContactSchema = z.object({
  phone: z
    .string()
    .trim()
    .min(4, 'Phone number must be at least 4 characters')
    .max(32, 'Phone number must be at most 32 characters')
    .optional(),
  defaultCountryCode: z
    .string()
    .trim()
    .regex(/^\+?\d{1,4}$/, 'Country code must be 1 to 4 digits (e.g. +91)')
    .optional(),
  name: z.string().trim().min(1).max(160).optional().nullable(),
  email: z.string().trim().email('Invalid email address').max(255).optional().nullable(),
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

export const bulkRecordConsentSchema = z.object({
  contactIds: z
    .array(z.string().uuid('Invalid contactId'))
    .min(1, 'Select at least one contact')
    .max(200, 'At most 200 contacts can be updated at once'),
  status: z.enum(['OPTED_IN', 'OPTED_OUT']),
  purpose: z.string().trim().min(2).max(80).default('whatsapp_marketing'),
  source: z.string().trim().min(2).max(120).default('manual_bulk'),
  evidenceRef: z.string().trim().max(255).optional().nullable(),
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
export type BulkRecordConsentDto = z.infer<typeof bulkRecordConsentSchema>;
export type ImportContactsCsvDto = z.infer<typeof importContactsCsvSchema>;
