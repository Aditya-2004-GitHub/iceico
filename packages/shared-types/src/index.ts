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
