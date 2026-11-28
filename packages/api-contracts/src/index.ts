import { z } from 'zod';

export const apiMetaSchema = z.object({
  requestId: z.string(),
});

export const apiErrorDetailSchema = z.object({
  field: z.string().optional(),
  message: z.string(),
  code: z.string().optional(),
});

export const apiErrorResponseSchema = z.object({
  success: z.literal(false),
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.array(apiErrorDetailSchema).optional(),
  }),
  meta: apiMetaSchema,
});

export const healthPayloadSchema = z.object({
  status: z.literal('ok'),
  service: z.string(),
  environment: z.string(),
  uptimeSeconds: z.number(),
  timestamp: z.string(),
});

export const dependencyCheckResultSchema = z.object({
  status: z.enum(['up', 'down', 'not_configured']),
  latencyMs: z.number().optional(),
  message: z.string().optional(),
});

export const readinessPayloadSchema = z.object({
  status: z.enum(['ready', 'not_ready']),
  service: z.string(),
  timestamp: z.string(),
  dependencies: z.object({
    postgres: dependencyCheckResultSchema,
    redis: dependencyCheckResultSchema,
  }),
});

export const apiRootPayloadSchema = z.object({
  name: z.string(),
  version: z.string(),
  status: z.literal('running'),
  documentation: z.string(),
});

export type HealthResponseDto = z.infer<typeof healthPayloadSchema>;
export type ReadinessResponseDto = z.infer<typeof readinessPayloadSchema>;
export type ApiRootResponseDto = z.infer<typeof apiRootPayloadSchema>;
