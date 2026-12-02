import { HttpClient, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import type {
  MessageTemplateDto,
  PaginatedResultDto,
  TemplateSyncResultDto,
} from '@whatsapp-saas/shared-types';
import { map, Observable } from 'rxjs';
import { environment } from '../../../environments/environment';

interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
}

@Injectable({ providedIn: 'root' })
export class TemplatesApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiBaseUrl}/templates`;

  list(params?: {
    page?: number;
    pageSize?: number;
    language?: string;
    category?: string;
    status?: string;
    search?: string;
  }): Observable<PaginatedResultDto<MessageTemplateDto>> {
    let httpParams = new HttpParams();
    if (params?.page) httpParams = httpParams.set('page', String(params.page));
    if (params?.pageSize) httpParams = httpParams.set('pageSize', String(params.pageSize));
    if (params?.language) httpParams = httpParams.set('language', params.language);
    if (params?.category) httpParams = httpParams.set('category', params.category);
    if (params?.status) httpParams = httpParams.set('status', params.status);
    if (params?.search) httpParams = httpParams.set('search', params.search);

    return this.http
      .get<ApiSuccessEnvelope<PaginatedResultDto<MessageTemplateDto>>>(this.baseUrl, {
        params: httpParams,
      })
      .pipe(map((res) => res.data));
  }

  sync(wabaId?: string): Observable<TemplateSyncResultDto> {
    return this.http
      .post<ApiSuccessEnvelope<TemplateSyncResultDto>>(
        `${this.baseUrl}/sync`,
        wabaId ? { wabaId } : {},
      )
      .pipe(map((res) => res.data));
  }
}
