import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import type {
  CampaignAudienceExclusionDto,
  CampaignAudiencePreviewDto,
  CampaignAudienceStatusDto,
  CampaignAudienceSummaryDto,
  CampaignDispatchResultDto,
  CampaignDto,
  CampaignRecipientDto,
  CampaignStatsDto,
  CampaignTypeDto,
  ContactConsentStatus,
  CursorPaginatedResultDto,
} from '@whatsapp-saas/shared-types';
import { map, Observable } from 'rxjs';
import { environment } from '../../../environments/environment';

interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
}

export interface CreateCampaignPayload {
  name: string;
  description?: string | null;
  campaignType?: CampaignTypeDto;
  templateId?: string | null;
  scheduledAt?: string | null;
  config?: Record<string, unknown>;
}

export interface UpdateCampaignPayload {
  name?: string;
  description?: string | null;
  campaignType?: CampaignTypeDto;
  templateId?: string | null;
  scheduledAt?: string | null;
  config?: Record<string, unknown>;
  status?: 'DRAFT' | 'SCHEDULED' | 'CANCELLED';
}

export interface AudienceSelectionPayload {
  groupIds: string[];
  filters?: {
    consentStatus?: ContactConsentStatus;
    search?: string;
    source?: string;
  };
  batchSize?: number;
}

export interface MaterializeAudienceResponse {
  campaign: CampaignDto;
  summary: CampaignAudienceSummaryDto;
  alreadyMaterialized: boolean;
}

export interface CampaignMediaAssetDto {
  id: string;
  mediaType: 'IMAGE' | 'DOCUMENT' | 'VIDEO';
  mimeType: string;
  originalFilename: string | null;
  fileSize: number;
  processingStatus: 'PENDING' | 'READY' | 'FAILED';
  scanStatus: 'PENDING' | 'CLEAN' | 'INFECTED' | 'SKIPPED';
}

export function extractCampaignApiError(err: unknown, fallback: string): string {
  if (err instanceof HttpErrorResponse) {
    if (err.status === 401) {
      return 'Your session has expired. Please sign in again.';
    }
    if (err.status === 403) {
      return 'You do not have permission to perform this campaign action.';
    }
    const body = err.error as { error?: { message?: string }; message?: string } | null | undefined;
    const msg = body?.error?.message ?? body?.message;
    if (typeof msg === 'string' && msg.trim().length > 0) {
      return msg;
    }
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return fallback;
}

@Injectable({ providedIn: 'root' })
export class CampaignsApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiBaseUrl}/campaigns`;

  list(params?: {
    search?: string;
    status?: string;
    cursor?: string;
    limit?: number;
  }): Observable<CursorPaginatedResultDto<CampaignDto>> {
    let httpParams = new HttpParams();
    if (params?.search) httpParams = httpParams.set('search', params.search);
    if (params?.status && params.status !== 'ALL') {
      httpParams = httpParams.set('status', params.status);
    }
    if (params?.cursor) httpParams = httpParams.set('cursor', params.cursor);
    if (params?.limit) httpParams = httpParams.set('limit', String(params.limit));

    return this.http
      .get<ApiSuccessEnvelope<CursorPaginatedResultDto<CampaignDto>>>(this.baseUrl, {
        params: httpParams,
      })
      .pipe(map((res) => res.data));
  }

  get(campaignId: string): Observable<CampaignDto> {
    return this.http
      .get<ApiSuccessEnvelope<CampaignDto>>(`${this.baseUrl}/${campaignId}`)
      .pipe(map((res) => res.data));
  }

  create(payload: CreateCampaignPayload): Observable<CampaignDto> {
    return this.http
      .post<ApiSuccessEnvelope<CampaignDto>>(this.baseUrl, payload)
      .pipe(map((res) => res.data));
  }

  update(campaignId: string, payload: UpdateCampaignPayload): Observable<CampaignDto> {
    return this.http
      .patch<ApiSuccessEnvelope<CampaignDto>>(`${this.baseUrl}/${campaignId}`, payload)
      .pipe(map((res) => res.data));
  }

  delete(campaignId: string): Observable<{ deleted: boolean; id: string }> {
    return this.http
      .delete<ApiSuccessEnvelope<{ deleted: boolean; id: string }>>(`${this.baseUrl}/${campaignId}`)
      .pipe(map((res) => res.data));
  }

  dispatch(campaignId: string, batchSize = 100): Observable<CampaignDispatchResultDto> {
    return this.http
      .post<ApiSuccessEnvelope<CampaignDispatchResultDto>>(
        `${this.baseUrl}/${campaignId}/dispatch`,
        { batchSize },
      )
      .pipe(map((res) => res.data));
  }

  getStats(campaignId: string): Observable<CampaignStatsDto> {
    return this.http
      .get<ApiSuccessEnvelope<CampaignStatsDto>>(`${this.baseUrl}/${campaignId}/stats`)
      .pipe(map((res) => res.data));
  }

  previewAudience(
    campaignId: string,
    payload: AudienceSelectionPayload,
  ): Observable<CampaignAudiencePreviewDto> {
    return this.http
      .post<ApiSuccessEnvelope<CampaignAudiencePreviewDto>>(
        `${this.baseUrl}/${campaignId}/audience/preview`,
        payload,
      )
      .pipe(map((res) => res.data));
  }

  materializeAudience(
    campaignId: string,
    payload: AudienceSelectionPayload,
  ): Observable<MaterializeAudienceResponse> {
    return this.http
      .post<ApiSuccessEnvelope<MaterializeAudienceResponse>>(
        `${this.baseUrl}/${campaignId}/audience/materialize`,
        payload,
      )
      .pipe(map((res) => res.data));
  }

  getAudienceStatus(campaignId: string): Observable<CampaignAudienceStatusDto> {
    return this.http
      .get<ApiSuccessEnvelope<CampaignAudienceStatusDto>>(`${this.baseUrl}/${campaignId}/audience`)
      .pipe(map((res) => res.data));
  }

  listRecipients(
    campaignId: string,
    params?: { status?: string; cursor?: string; limit?: number },
  ): Observable<CursorPaginatedResultDto<CampaignRecipientDto>> {
    let httpParams = new HttpParams();
    if (params?.status && params.status !== 'ALL') {
      httpParams = httpParams.set('status', params.status);
    }
    if (params?.cursor) httpParams = httpParams.set('cursor', params.cursor);
    if (params?.limit) httpParams = httpParams.set('limit', String(params.limit));

    return this.http
      .get<ApiSuccessEnvelope<CursorPaginatedResultDto<CampaignRecipientDto>>>(
        `${this.baseUrl}/${campaignId}/recipients`,
        { params: httpParams },
      )
      .pipe(map((res) => res.data));
  }

  listExclusions(
    campaignId: string,
    params?: { reason?: string; cursor?: string; limit?: number },
  ): Observable<CursorPaginatedResultDto<CampaignAudienceExclusionDto>> {
    let httpParams = new HttpParams();
    if (params?.reason && params.reason !== 'ALL') {
      httpParams = httpParams.set('reason', params.reason);
    }
    if (params?.cursor) httpParams = httpParams.set('cursor', params.cursor);
    if (params?.limit) httpParams = httpParams.set('limit', String(params.limit));

    return this.http
      .get<ApiSuccessEnvelope<CursorPaginatedResultDto<CampaignAudienceExclusionDto>>>(
        `${this.baseUrl}/${campaignId}/exclusions`,
        { params: httpParams },
      )
      .pipe(map((res) => res.data));
  }

  uploadHeaderImage(file: File): Observable<CampaignMediaAssetDto> {
    const formData = new FormData();
    formData.append('mediaType', 'IMAGE');
    formData.append('file', file, file.name);
    return this.http
      .post<ApiSuccessEnvelope<{ mediaAsset: CampaignMediaAssetDto }>>(
        `${environment.apiBaseUrl}/media/upload`,
        formData,
      )
      .pipe(map((r) => r.data.mediaAsset));
  }

  getMediaContentBlob(mediaId: string): Observable<Blob> {
    return this.http.get(`${environment.apiBaseUrl}/media/${encodeURIComponent(mediaId)}/content`, {
      responseType: 'blob',
    });
  }
}
