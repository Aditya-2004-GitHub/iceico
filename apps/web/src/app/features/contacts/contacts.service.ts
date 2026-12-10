import { HttpClient, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import type {
  ConsentRecordDto,
  ContactDto,
  ContactImportResultDto,
  ContactSuppressionDto,
  PaginatedResultDto,
} from '@whatsapp-saas/shared-types';
import { map, Observable } from 'rxjs';
import { environment } from '../../../environments/environment';

interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
}

@Injectable({ providedIn: 'root' })
export class ContactsApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiBaseUrl}/contacts`;

  list(params: {
    page?: number;
    pageSize?: number;
    search?: string;
    status?: 'active' | 'archived' | 'all';
    consentStatus?: string;
    groupId?: string;
  }): Observable<PaginatedResultDto<ContactDto>> {
    let httpParams = new HttpParams();
    if (params.page) httpParams = httpParams.set('page', String(params.page));
    if (params.pageSize) httpParams = httpParams.set('pageSize', String(params.pageSize));
    if (params.search) httpParams = httpParams.set('search', params.search);
    if (params.status) httpParams = httpParams.set('status', params.status);
    if (params.consentStatus) httpParams = httpParams.set('consentStatus', params.consentStatus);
    if (params.groupId) httpParams = httpParams.set('groupId', params.groupId);

    return this.http
      .get<ApiSuccessEnvelope<PaginatedResultDto<ContactDto>>>(this.baseUrl, { params: httpParams })
      .pipe(map((res) => res.data));
  }

  getDetails(contactId: string): Observable<{
    contact: ContactDto;
    consentHistory: ConsentRecordDto[];
    suppression: ContactSuppressionDto;
  }> {
    return this.http
      .get<
        ApiSuccessEnvelope<{
          contact: ContactDto;
          consentHistory: ConsentRecordDto[];
          suppression: ContactSuppressionDto;
        }>
      >(`${this.baseUrl}/${contactId}`)
      .pipe(map((res) => res.data));
  }

  create(payload: {
    phone: string;
    defaultCountryCode?: string;
    name?: string | null;
    email?: string | null;
    source?: string;
    attributes?: Record<string, string | number | boolean | null>;
  }): Observable<ContactDto> {
    return this.http
      .post<ApiSuccessEnvelope<ContactDto>>(this.baseUrl, payload)
      .pipe(map((res) => res.data));
  }

  update(
    contactId: string,
    payload: {
      phone?: string;
      defaultCountryCode?: string;
      name?: string | null;
      email?: string | null;
      source?: string;
    },
  ): Observable<ContactDto> {
    return this.http
      .patch<ApiSuccessEnvelope<ContactDto>>(`${this.baseUrl}/${contactId}`, payload)
      .pipe(map((res) => res.data));
  }

  archive(contactId: string): Observable<ContactDto> {
    return this.http
      .post<ApiSuccessEnvelope<ContactDto>>(`${this.baseUrl}/${contactId}/archive`, {})
      .pipe(map((res) => res.data));
  }

  restore(contactId: string): Observable<ContactDto> {
    return this.http
      .post<ApiSuccessEnvelope<ContactDto>>(`${this.baseUrl}/${contactId}/restore`, {})
      .pipe(map((res) => res.data));
  }

  recordConsent(
    contactId: string,
    payload: {
      status: 'OPTED_IN' | 'OPTED_OUT';
      purpose: string;
      source: string;
      evidenceRef?: string | null;
    },
  ): Observable<{ contact: ContactDto; record: ConsentRecordDto; idempotent: boolean }> {
    return this.http
      .post<
        ApiSuccessEnvelope<{ contact: ContactDto; record: ConsentRecordDto; idempotent: boolean }>
      >(`${this.baseUrl}/${contactId}/consent`, payload)
      .pipe(map((res) => res.data));
  }

  bulkRecordConsent(payload: {
    contactIds: string[];
    status: 'OPTED_IN' | 'OPTED_OUT';
    purpose?: string;
    source?: string;
  }): Observable<{ updatedCount: number; status: 'OPTED_IN' | 'OPTED_OUT' }> {
    return this.http
      .post<ApiSuccessEnvelope<{ updatedCount: number; status: 'OPTED_IN' | 'OPTED_OUT' }>>(
        `${this.baseUrl}/bulk-consent`,
        payload,
      )
      .pipe(map((res) => res.data));
  }

  importCsv(payload: {
    csvText: string;
    defaultCountryCode?: string;
    dryRun: boolean;
    source?: string;
  }): Observable<ContactImportResultDto> {
    return this.http
      .post<ApiSuccessEnvelope<ContactImportResultDto>>(`${this.baseUrl}/import`, payload)
      .pipe(map((res) => res.data));
  }

  exportCsv(status: 'active' | 'archived' | 'all' = 'active'): Observable<string> {
    return this.http.get(`${this.baseUrl}/export`, {
      params: new HttpParams().set('status', status),
      responseType: 'text',
    });
  }
}
