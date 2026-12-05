import type { DatabaseService } from '@whatsapp-saas/database';
import type { AppLogger } from './common/logger/logger.js';
import type { CampaignsRepository } from './modules/campaigns/campaigns.repository.js';
import type { CampaignDispatchDispatcher } from './modules/campaigns/campaigns.dispatcher.js';
import type { MessagesRepository } from './modules/messages/messages.repository.js';
import type { OutboundMessageDispatcher } from './modules/messages/messages.dispatcher.js';

export interface TenantRecoverySweepDeps {
  platformAdminDb: DatabaseService;
  logger: AppLogger;
  outbound?: {
    repo: MessagesRepository;
    dispatcher: OutboundMessageDispatcher;
  } | null;
  campaigns?: {
    repo: CampaignsRepository;
    dispatcher: CampaignDispatchDispatcher;
  } | null;
  realtime?: {
    recoverPendingOutboxEvents: (tenantId: string, limit?: number) => Promise<number>;
  } | null;
}

export async function runTenantRecoverySweep(deps: TenantRecoverySweepDeps): Promise<void> {
  if (!deps.outbound && !deps.campaigns) {
    return;
  }

  const activeTenants = await deps.platformAdminDb.client.tenant.findMany({
    where: { status: 'ACTIVE', deletedAt: null },
    select: { id: true },
    take: 200,
  });

  for (const t of activeTenants) {
    const msgRes = deps.outbound
      ? await deps.outbound.repo.recoverTenantOutboundDispatches(
          t.id,
          deps.outbound.dispatcher,
          deps.logger,
          50,
        )
      : { recovered: 0, staleReclaimed: 0, failed: 0 };

    const campRes = deps.campaigns
      ? await deps.campaigns.repo.recoverTenantCampaignDispatches(
          t.id,
          deps.campaigns.dispatcher,
          deps.logger,
          20,
        )
      : { recovered: 0, staleReclaimed: 0, failed: 0 };

    const outboxRecovered = deps.realtime
      ? await deps.realtime.recoverPendingOutboxEvents(t.id, 100)
      : 0;

    if (
      msgRes.recovered > 0 ||
      msgRes.staleReclaimed > 0 ||
      msgRes.failed > 0 ||
      campRes.recovered > 0 ||
      campRes.staleReclaimed > 0 ||
      campRes.failed > 0 ||
      outboxRecovered > 0
    ) {
      deps.logger.info(
        { tenantId: t.id, ...msgRes, campaignRecovery: campRes, outboxRecovered },
        'Automatic outbound, campaign & outbox recovery cycle completed',
      );
    }
  }
}
