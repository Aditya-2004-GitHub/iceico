import type {
  ApiErrorDetail,
  ApiErrorResponse,
  ApiSuccessResponse,
} from '@whatsapp-saas/shared-types';

export function buildSuccessResponse<T>(data: T, requestId: string): ApiSuccessResponse<T> {
  return {
    success: true,
    data,
    meta: { requestId },
  };
}

export function buildErrorResponse(
  code: string,
  message: string,
  requestId: string,
  details?: ApiErrorDetail[],
): ApiErrorResponse {
  return {
    success: false,
    error: {
      code,
      message,
      ...(details && details.length > 0 ? { details } : {}),
    },
    meta: { requestId },
  };
}
