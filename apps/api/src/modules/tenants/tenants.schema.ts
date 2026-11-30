import { z } from 'zod';

export const switchTenantSchema = z.object({
  tenantId: z.string().uuid('Valid tenantId UUID is required'),
});

export type SwitchTenantDto = z.infer<typeof switchTenantSchema>;
