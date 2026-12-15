export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  return 'Unknown error';
}

export function sanitizeHeaderValue(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) {
    return undefined;
  }
  return /^[a-zA-Z0-9._-]+$/.test(trimmed) ? trimmed : undefined;
}

export function parseCsvList(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export const MARKETING_CONSENT_PURPOSES = ['whatsapp_marketing', 'all'] as const;
export const TRANSACTIONAL_CONSENT_PURPOSES = [
  'whatsapp_transactional',
  'whatsapp_utility',
  'all',
] as const;

export const CONSENT_RECORD_ORDER_BY = [
  { capturedAt: 'desc' as const },
  { createdAt: 'desc' as const },
  { id: 'desc' as const },
];

export type ConsentStatusValue = 'OPTED_IN' | 'OPTED_OUT' | 'UNKNOWN';

export function resolveEffectiveMarketingConsent<T extends ConsentStatusValue>(
  contactConsentStatus: T,
  consentRecords: ReadonlyArray<{ purpose: string; status: T }>,
): T {
  const latestMarketing = consentRecords.find(
    (r) => r.purpose === 'whatsapp_marketing' || r.purpose === 'all',
  );
  return latestMarketing?.status ?? contactConsentStatus;
}

export function resolveEffectiveTransactionalConsent<T extends ConsentStatusValue>(
  consentRecords: ReadonlyArray<{ purpose: string; status: T }>,
): T | undefined {
  const latestTransactional = consentRecords.find(
    (r) =>
      r.purpose === 'whatsapp_transactional' ||
      r.purpose === 'whatsapp_utility' ||
      r.purpose === 'all',
  );
  return latestTransactional?.status;
}

export const CAMPAIGN_RECIPIENT_STATUS_RANK: Record<string, number> = {
  PENDING: 0,
  QUEUED: 1,
  PROCESSING: 2,
  SENT: 3,
  DELIVERED: 4,
  READ: 5,
  FAILED: -1,
  SKIPPED: -1,
  CANCELLED: -1,
  UNKNOWN: -1,
};

const TERMINAL_RECIPIENT_STATUSES = new Set(['FAILED', 'SKIPPED', 'CANCELLED', 'READ']);

export function canAdvanceCampaignRecipientStatus(
  currentStatus: string,
  nextStatus: string,
): boolean {
  if (TERMINAL_RECIPIENT_STATUSES.has(currentStatus)) {
    return false;
  }
  if (currentStatus === nextStatus) {
    return false;
  }
  if (nextStatus === 'UNKNOWN') {
    return (
      currentStatus === 'PENDING' || currentStatus === 'QUEUED' || currentStatus === 'PROCESSING'
    );
  }
  if (nextStatus === 'FAILED' || nextStatus === 'CANCELLED' || nextStatus === 'SKIPPED') {
    return currentStatus !== 'DELIVERED' && currentStatus !== 'READ';
  }
  if (currentStatus === 'UNKNOWN') {
    return nextStatus === 'SENT' || nextStatus === 'DELIVERED' || nextStatus === 'READ';
  }
  const currentRank = CAMPAIGN_RECIPIENT_STATUS_RANK[currentStatus] ?? -1;
  const nextRank = CAMPAIGN_RECIPIENT_STATUS_RANK[nextStatus] ?? -1;
  return nextRank > currentRank;
}

export * from './media-storage.js';
