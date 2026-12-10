import { HttpClient, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import type {
  CursorPaginatedResultDto,
  MessageDto,
  MessageEventDto,
} from '@whatsapp-saas/shared-types';
import { map, Observable } from 'rxjs';
import { environment } from '../../../environments/environment';

interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
}

@Injectable({ providedIn: 'root' })
export class MessagesApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = environment.apiBaseUrl;

  list(params?: {
    cursor?: string;
    limit?: number;
    direction?: string;
    status?: string;
    type?: string;
    contactId?: string;
  }): Observable<CursorPaginatedResultDto<MessageDto>> {
    let httpParams = new HttpParams();
    if (params?.cursor) httpParams = httpParams.set('cursor', params.cursor);
    if (params?.limit) httpParams = httpParams.set('limit', String(params.limit));
    if (params?.direction) httpParams = httpParams.set('direction', params.direction);
    if (params?.status) httpParams = httpParams.set('status', params.status);
    if (params?.type) httpParams = httpParams.set('type', params.type);
    if (params?.contactId) httpParams = httpParams.set('contactId', params.contactId);

    return this.http
      .get<ApiSuccessEnvelope<CursorPaginatedResultDto<MessageDto>>>(`${this.baseUrl}/messages`, {
        params: httpParams,
      })
      .pipe(map((res) => res.data));
  }

  getDetails(messageId: string): Observable<{ message: MessageDto; events: MessageEventDto[] }> {
    return this.http
      .get<ApiSuccessEnvelope<{ message: MessageDto; events: MessageEventDto[] }>>(
        `${this.baseUrl}/messages/${messageId}`,
      )
      .pipe(map((res) => res.data));
  }

  sendText(payload: {
    contactId: string;
    body: string;
    purpose: 'whatsapp_marketing' | 'whatsapp_transactional' | 'whatsapp_utility';
    previewUrl?: boolean;
    idempotencyKey?: string;
  }): Observable<{ message: MessageDto; idempotent: boolean; dispatched: boolean }> {
    return this.http
      .post<ApiSuccessEnvelope<{ message: MessageDto; idempotent: boolean; dispatched: boolean }>>(
        `${this.baseUrl}/messages/text`,
        payload,
      )
      .pipe(map((res) => res.data));
  }

  sendTemplate(payload: {
    contactId: string;
    templateId: string;
    components?: Array<Record<string, unknown>>;
    purpose?: 'whatsapp_marketing' | 'whatsapp_transactional' | 'whatsapp_utility';
    idempotencyKey?: string;
  }): Observable<{ message: MessageDto; idempotent: boolean; dispatched: boolean }> {
    return this.http
      .post<ApiSuccessEnvelope<{ message: MessageDto; idempotent: boolean; dispatched: boolean }>>(
        `${this.baseUrl}/messages/template`,
        payload,
      )
      .pipe(map((res) => res.data));
  }
}
