export interface ApiMeta {
  requestId: string;
}

export interface ApiSuccessResponse<T> {
  success: true;
  data: T;
  meta: ApiMeta;
}

export interface ApiErrorDetail {
  field?: string;
  message: string;
  code?: string;
}

export interface ApiErrorBody {
  code: string;
  message: string;
  details?: ApiErrorDetail[];
}

export interface ApiErrorResponse {
  success: false;
  error: ApiErrorBody;
  meta: ApiMeta;
}

export type ApiResponse<T> = ApiSuccessResponse<T> | ApiErrorResponse;

export type DependencyStatus = 'up' | 'down' | 'not_configured';

export interface DependencyCheckResult {
  status: DependencyStatus;
  latencyMs?: number;
  message?: string;
}

export interface HealthPayload {
  status: 'ok';
  service: string;
  environment: string;
  uptimeSeconds: number;
  timestamp: string;
}

export interface ReadinessPayload {
  status: 'ready' | 'not_ready';
  service: string;
  timestamp: string;
  dependencies: {
    postgres: DependencyCheckResult;
    redis: DependencyCheckResult;
  };
}

export interface ApiRootPayload {
  name: string;
  version: string;
  status: 'running';
  documentation: string;
}

export interface MetaWebhookJobPayload {
  webhookEventId: string;
  tenantId: string;
  provider: 'meta';
  eventType: string;
}

export type ContactConsentStatus = 'UNKNOWN' | 'OPTED_IN' | 'OPTED_OUT';

export type MessagePurpose = 'MARKETING' | 'TRANSACTIONAL' | 'UTILITY';

export interface ContactDto {
  id: string;
  phoneE164: string;
  name: string | null;
  email: string | null;
  source: string;
  attributes: Record<string, string | number | boolean | null>;
  consentStatus: ContactConsentStatus;
  lastConsentAt: string | null;
  lastConsentSource: string | null;
  archived: boolean;
  deletedAt: string | null;
  groups: Array<{ id: string; name: string }>;
  createdAt: string;
  updatedAt: string;
}

export interface ConsentRecordDto {
  id: string;
  contactId: string;
  purpose: string;
  status: ContactConsentStatus;
  source: string;
  capturedAt: string;
  evidenceRef: string | null;
  createdAt: string;
}

export interface ContactSuppressionDto {
  contactId: string;
  consentStatus: ContactConsentStatus;
  marketingAllowed: boolean;
  transactionalAllowed: boolean;
  reason: string;
}

export interface ContactImportErrorItem {
  row: number;
  phone: string;
  code: string;
  message: string;
}

export interface ContactImportResultDto {
  dryRun: boolean;
  totalRows: number;
  validRows: number;
  createdCount: number;
  duplicateInFileCount: number;
  duplicateExistingCount: number;
  errorCount: number;
  errors: ContactImportErrorItem[];
  preview: Array<{
    row: number;
    phoneE164: string;
    name: string | null;
    email: string | null;
    status: 'ready' | 'duplicate_in_file' | 'duplicate_existing' | 'invalid';
  }>;
}

export interface ContactGroupDto {
  id: string;
  name: string;
  description: string | null;
  memberCount: number;
  archived: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type WhatsAppTemplateStatus =
  'DRAFT' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'PAUSED' | 'DISABLED';

export interface MessageTemplateDto {
  id: string;
  wabaId: string;
  metaWabaId: string;
  wabaDisplayName: string;
  metaTemplateId: string | null;
  name: string;
  language: string;
  category: string;
  status: WhatsAppTemplateStatus;
  components: unknown[];
  providerMetadata: Record<string, unknown>;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TemplateSyncResultDto {
  wabaId: string;
  metaWabaId: string;
  pagesFetched: number;
  fetchedCount: number;
  createdCount: number;
  updatedCount: number;
  syncedAt: string;
}

export interface PaginatedResultDto<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface OutboundMessageJobPayload {
  messageId: string;
  tenantId: string;
  purpose: string;
}

export interface InboundMediaJobPayload {
  tenantId: string;
  messageId: string;
}

export type MessageDirectionType = 'INBOUND' | 'OUTBOUND';

export type MessageTypeValue =
  'TEXT' | 'TEMPLATE' | 'IMAGE' | 'VIDEO' | 'DOCUMENT' | 'AUDIO' | 'INTERACTIVE' | 'UNKNOWN';

export type MessageStatusType =
  | 'QUEUED'
  | 'PROCESSING'
  | 'ACCEPTED'
  | 'SENT'
  | 'DELIVERED'
  | 'READ'
  | 'FAILED'
  | 'CANCELLED'
  | 'UNKNOWN';

export interface QuotedMessagePreviewDto {
  id: string;
  metaMessageId: string | null;
  direction: MessageDirectionType;
  type: MessageTypeValue;
  senderName: string | null;
  textPreview: string | null;
  mediaAssetId: string | null;
  caption: string | null;
}

export interface MessageDto {
  id: string;
  conversationId: string;
  wabaId: string | null;
  phoneNumberId: string | null;
  contactId: string | null;
  contactName: string | null;
  contactPhoneE164: string | null;
  direction: MessageDirectionType;
  type: MessageTypeValue;
  status: MessageStatusType;
  purpose: string;
  templateId: string | null;
  templateName: string | null;
  templateLanguage: string | null;
  mediaAssetId?: string | null;
  caption?: string | null;
  replyToMessageId?: string | null;
  replyToMetaMessageId?: string | null;
  replyToMessage?: QuotedMessagePreviewDto | null;
  metaMessageId: string | null;
  idempotencyKey: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  attemptCount: number;
  payload: Record<string, unknown>;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MessageEventDto {
  id: string;
  messageId: string;
  previousStatus: MessageStatusType | null;
  eventType: MessageStatusType;
  source: string;
  providerEventId: string | null;
  providerTimestamp: string | null;
  occurredAt: string;
  createdAt: string;
}

export interface CursorPaginatedResultDto<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

export type ConversationStatusDto = 'OPEN' | 'PENDING' | 'RESOLVED' | 'CLOSED';

export interface ConversationDto {
  id: string;
  tenantId: string;
  phoneNumberId: string;
  displayPhoneNumber: string;
  contactId: string;
  contactName: string | null;
  contactPhoneE164: string;
  contactEmail: string | null;
  contactConsentStatus: ContactConsentStatus;
  status: ConversationStatusDto;
  assignedUserId: string | null;
  assignedUserName: string | null;
  assignedUserEmail: string | null;
  unreadCount: number;
  lastMessagePreview: string | null;
  lastMessageAt: string | null;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InboxMemberDto {
  userId: string;
  name: string;
  email: string;
  roleName: string;
}

export type RealtimeEventName =
  | 'conversation.created'
  | 'conversation.updated'
  | 'conversation.assigned'
  | 'conversation.closed'
  | 'conversation.reopened'
  | 'conversation.unread.updated'
  | 'message.created'
  | 'message.status.updated';

export interface RealtimeEventEnvelope<T = Record<string, unknown>> {
  eventId: string;
  eventType: RealtimeEventName;
  tenantId: string;
  aggregateId: string;
  occurredAt: string;
  payload: T;
}

export type CampaignTypeDto = 'BROADCAST' | 'SCHEDULED';

export type CampaignStatusDto =
  'DRAFT' | 'SCHEDULED' | 'QUEUED' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED' | 'FAILED';

export type CampaignRecipientStatusDto =
  | 'PENDING'
  | 'QUEUED'
  | 'PROCESSING'
  | 'SENT'
  | 'DELIVERED'
  | 'READ'
  | 'FAILED'
  | 'SKIPPED'
  | 'UNKNOWN'
  | 'CANCELLED';

export type CampaignMaterializationStatusDto =
  'NOT_STARTED' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED';

export type CampaignExclusionReasonDto =
  'INVALID_PHONE' | 'ARCHIVED_CONTACT' | 'CONSENT_OPTED_OUT' | 'CONSENT_UNKNOWN';

export interface CampaignRecipientSnapshotV1 {
  version: 1;
  contactId: string;
  phoneE164: string;
  displayName: string | null;
  attributes: Record<string, unknown>;
  sourceGroupIds: string[];
  consentStatusAtSnapshot: ContactConsentStatus;
  capturedAt: string;
}

export interface CampaignAudienceSummaryDto {
  selectedCount: number;
  deduplicatedCount: number;
  duplicateCount: number;
  eligibleCount: number;
  excludedCount: number;
  materializedCount: number;
  batchCount: number;
  exclusionsByReason: Record<CampaignExclusionReasonDto, number>;
}

export interface CampaignAudiencePreviewDto extends CampaignAudienceSummaryDto {
  campaignId: string;
  groupIds: string[];
}

export interface CampaignAudienceStatusDto {
  campaignId: string;
  materializationStatus: CampaignMaterializationStatusDto;
  materializedAt: string | null;
  materializationLeaseExpiresAt: string | null;
  materializationError: string | null;
  summary: CampaignAudienceSummaryDto | null;
}

export interface CampaignAudienceExclusionDto {
  id: string;
  tenantId: string;
  campaignId: string;
  contactId: string;
  reason: CampaignExclusionReasonDto;
  detail: string | null;
  snapshot: CampaignRecipientSnapshotV1 | Record<string, unknown>;
  createdAt: string;
}

export interface CampaignDto {
  id: string;
  tenantId: string;
  name: string;
  description: string | null;
  status: CampaignStatusDto;
  campaignType: CampaignTypeDto;
  templateId: string | null;
  templateName: string | null;
  templateLanguage: string | null;
  config: Record<string, unknown>;
  materializationStatus: CampaignMaterializationStatusDto;
  materializedAt: string | null;
  audienceSummary: CampaignAudienceSummaryDto | null;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  dispatchGeneration?: number;
  dispatchPreparedAt?: string | null;
  dispatchError?: string | null;
  createdByUserId: string | null;
  updatedByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Live contact metadata retained strictly for UI convenience.
 * Authoritative historical campaign values live in `snapshot`.
 */
export interface CampaignRecipientLiveContactDto {
  name: string | null;
  phoneE164: string;
  consentStatus: ContactConsentStatus;
}

export interface CampaignRecipientDto {
  id: string;
  tenantId: string;
  campaignId: string;
  contactId: string;
  status: CampaignRecipientStatusDto;
  snapshotVersion: number;
  snapshot: CampaignRecipientSnapshotV1 | Record<string, unknown>;
  liveContact: CampaignRecipientLiveContactDto;
  messageId: string | null;
  errorCode: string | null;
  failureMessage: string | null;
  queuedAt: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CampaignStatsDto {
  campaignId: string;
  totalRecipients: number;
  byStatus: Record<CampaignRecipientStatusDto, number>;
}

export interface CampaignDispatchJobPayload {
  campaignId: string;
  tenantId: string;
  dispatchGeneration: number;
  cursorId?: string | null;
  sendCursorId?: string | null;
  batchSize?: number;
  trigger?: 'manual' | 'continuation' | 'send_continuation' | 'recovery';
}

export interface CampaignDispatchResultDto {
  campaign: CampaignDto;
  enqueued: boolean;
  alreadyDispatched: boolean;
}
