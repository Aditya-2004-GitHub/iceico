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
