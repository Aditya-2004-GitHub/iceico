export const APP_CONSTANTS = {
  API_PREFIX: '/api/v1',
  REQUEST_ID_HEADER: 'x-request-id',
  DEFAULT_BODY_LIMIT: '1mb',
  DEFAULT_RATE_LIMIT_WINDOW_MS: 60_000,
  DEFAULT_RATE_LIMIT_MAX: 100,
} as const;

export const QUEUE_NAMES = {
  BOOTSTRAP_HEALTH: 'bootstrap-health',
  META_WEBHOOK_EVENTS: 'meta-webhook-events',
  OUTBOUND_MESSAGES: 'outbound-messages',
  CAMPAIGN_DISPATCH: 'campaign-dispatch',
  MEDIA_PROCESSING: 'media-processing',
} as const;

export const REALTIME_PUBSUB_CHANNEL = 'whatsapp_saas:realtime_events' as const;
