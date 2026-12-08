import {
  CampaignRecipientStatus,
  CampaignStatus,
  type MessageStatus,
  type Prisma,
} from '@whatsapp-saas/database';
import { canAdvanceCampaignRecipientStatus } from '@whatsapp-saas/shared-utils';

export function mapMessageStatusToRecipientStatus(
  status: MessageStatus | CampaignRecipientStatus,
): CampaignRecipientStatus | null {
  switch (status) {
    case 'PROCESSING':
      return CampaignRecipientStatus.PROCESSING;
    case 'SENT':
    case 'ACCEPTED':
      return CampaignRecipientStatus.SENT;
    case 'DELIVERED':
      return CampaignRecipientStatus.DELIVERED;
    case 'READ':
      return CampaignRecipientStatus.READ;
    case 'FAILED':
      return CampaignRecipientStatus.FAILED;
    case 'CANCELLED':
      return CampaignRecipientStatus.CANCELLED;
    case 'UNKNOWN':
      return CampaignRecipientStatus.UNKNOWN;
    default:
      return null;
  }
}

export async function tryFinalizeCampaignCompletionTx(
  tx: Prisma.TransactionClient,
  tenantId: string,
  campaignId: string,
): Promise<boolean> {
  const nonTerminalCount = await tx.campaignRecipient.count({
    where: {
      tenantId,
      campaignId,
      status: {
        in: [
          CampaignRecipientStatus.PENDING,
          CampaignRecipientStatus.QUEUED,
          CampaignRecipientStatus.PROCESSING,
        ],
      },
    },
  });

  if (nonTerminalCount > 0) {
    return false;
  }

  const res = await tx.campaign.updateMany({
    where: {
      id: campaignId,
      tenantId,
      status: CampaignStatus.RUNNING,
      dispatchPreparedAt: { not: null },
    },
    data: {
      status: CampaignStatus.COMPLETED,
      completedAt: new Date(),
      dispatchOwnerId: null,
      dispatchLeaseExpiresAt: null,
    },
  });

  return res.count > 0;
}

export async function syncCampaignRecipientFromMessageOutcome(
  tx: Prisma.TransactionClient,
  tenantId: string,
  messageId: string,
  nextOutcome: MessageStatus | CampaignRecipientStatus,
  details?: {
    timestamp?: Date;
    errorCode?: string | null;
    failureMessage?: string | null;
    overrideStatus?: CampaignRecipientStatus;
  },
): Promise<void> {
  const targetStatus = details?.overrideStatus ?? mapMessageStatusToRecipientStatus(nextOutcome);
  if (!targetStatus) {
    return;
  }

  const recipient = await tx.campaignRecipient.findFirst({
    where: { tenantId, messageId },
    select: { id: true, campaignId: true, status: true },
  });
  if (!recipient) {
    return;
  }

  if (!canAdvanceCampaignRecipientStatus(recipient.status, targetStatus)) {
    return;
  }

  const ts = details?.timestamp ?? new Date();
  const updated = await tx.campaignRecipient.updateMany({
    where: {
      id: recipient.id,
      tenantId,
      status: recipient.status,
    },
    data: {
      status: targetStatus,
      ...(targetStatus === CampaignRecipientStatus.SENT ? { sentAt: ts } : {}),
      ...(targetStatus === CampaignRecipientStatus.DELIVERED ? { deliveredAt: ts } : {}),
      ...(targetStatus === CampaignRecipientStatus.READ ? { readAt: ts } : {}),
      ...(targetStatus === CampaignRecipientStatus.FAILED ? { failedAt: ts } : {}),
      ...(details?.errorCode !== undefined
        ? { errorCode: details.errorCode ? details.errorCode.slice(0, 64) : null }
        : {}),
      ...(details?.failureMessage !== undefined
        ? { failureMessage: details.failureMessage ? details.failureMessage.slice(0, 500) : null }
        : {}),
    },
  });

  if (updated.count === 1) {
    await tryFinalizeCampaignCompletionTx(tx, tenantId, recipient.campaignId);
  }
}
