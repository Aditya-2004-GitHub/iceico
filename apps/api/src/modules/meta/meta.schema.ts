import { z } from 'zod';

export const embeddedSignupCallbackSchema = z.object({
  state: z.string().trim().min(20, 'OAuth state is required'),
  event: z.enum(['FINISH', 'CANCEL', 'ERROR']).default('FINISH'),
  code: z.string().trim().min(8).optional(),
  wabaId: z.string().trim().min(1).max(64).optional(),
  phoneNumberId: z.string().trim().min(1).max(64).optional(),
  businessId: z.string().trim().min(1).max(64).optional(),
  currentStep: z.string().trim().max(120).optional(),
  errorMessage: z.string().trim().max(300).optional(),
});

export const metaDiagnosticsRequestSchema = z.object({
  accessToken: z.string().trim().min(10).optional(),
  wabaId: z.string().trim().min(1).max(64).optional(),
  phoneNumberId: z.string().trim().min(1).max(64).optional(),
});

export const wabaIdParamSchema = z.object({
  wabaId: z.string().uuid('Invalid wabaId UUID'),
});

export const metaWebhookVerifyQuerySchema = z.object({
  'hub.mode': z.string().optional(),
  'hub.verify_token': z.string().optional(),
  'hub.challenge': z.string().optional(),
});

export type EmbeddedSignupCallbackDto = z.infer<typeof embeddedSignupCallbackSchema>;
export type MetaDiagnosticsRequestDto = z.infer<typeof metaDiagnosticsRequestSchema>;
export type WabaIdParamDto = z.infer<typeof wabaIdParamSchema>;
export type MetaWebhookVerifyQueryDto = z.infer<typeof metaWebhookVerifyQuerySchema>;
