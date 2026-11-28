import type { DependencyCheckResult } from '@whatsapp-saas/shared-types';
import { checkPostgresReadiness as sharedCheckPostgresReadiness } from '@whatsapp-saas/database';

export async function checkPostgresReadiness(
  databaseUrl: string | undefined,
): Promise<DependencyCheckResult> {
  return sharedCheckPostgresReadiness(databaseUrl);
}
