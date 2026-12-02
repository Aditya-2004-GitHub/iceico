import { HttpClient, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import type { ContactDto, ContactGroupDto, PaginatedResultDto } from '@whatsapp-saas/shared-types';
import { map, Observable } from 'rxjs';
import { environment } from '../../../environments/environment';

interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
}

@Injectable({ providedIn: 'root' })
export class GroupsApiService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiBaseUrl}/groups`;

  list(params?: {
    page?: number;
    pageSize?: number;
    status?: 'active' | 'archived' | 'all';
    search?: string;
  }): Observable<PaginatedResultDto<ContactGroupDto>> {
    let httpParams = new HttpParams();
    if (params?.page) httpParams = httpParams.set('page', String(params.page));
    if (params?.pageSize) httpParams = httpParams.set('pageSize', String(params.pageSize));
    if (params?.status) httpParams = httpParams.set('status', params.status);
    if (params?.search) httpParams = httpParams.set('search', params.search);

    return this.http
      .get<ApiSuccessEnvelope<PaginatedResultDto<ContactGroupDto>>>(this.baseUrl, {
        params: httpParams,
      })
      .pipe(map((res) => res.data));
  }

  get(groupId: string): Observable<ContactGroupDto> {
    return this.http
      .get<ApiSuccessEnvelope<ContactGroupDto>>(`${this.baseUrl}/${groupId}`)
      .pipe(map((res) => res.data));
  }

  create(payload: { name: string; description?: string | null }): Observable<ContactGroupDto> {
    return this.http
      .post<ApiSuccessEnvelope<ContactGroupDto>>(this.baseUrl, payload)
      .pipe(map((res) => res.data));
  }

  update(
    groupId: string,
    payload: { name?: string; description?: string | null },
  ): Observable<ContactGroupDto> {
    return this.http
      .patch<ApiSuccessEnvelope<ContactGroupDto>>(`${this.baseUrl}/${groupId}`, payload)
      .pipe(map((res) => res.data));
  }

  archive(groupId: string): Observable<ContactGroupDto> {
    return this.http
      .post<ApiSuccessEnvelope<ContactGroupDto>>(`${this.baseUrl}/${groupId}/archive`, {})
      .pipe(map((res) => res.data));
  }

  restore(groupId: string): Observable<ContactGroupDto> {
    return this.http
      .post<ApiSuccessEnvelope<ContactGroupDto>>(`${this.baseUrl}/${groupId}/restore`, {})
      .pipe(map((res) => res.data));
  }

  listMembers(
    groupId: string,
    page = 1,
    pageSize = 20,
  ): Observable<PaginatedResultDto<ContactDto>> {
    return this.http
      .get<ApiSuccessEnvelope<PaginatedResultDto<ContactDto>>>(
        `${this.baseUrl}/${groupId}/members`,
        {
          params: new HttpParams().set('page', String(page)).set('pageSize', String(pageSize)),
        },
      )
      .pipe(map((res) => res.data));
  }

  addMembers(
    groupId: string,
    contactIds: string[],
  ): Observable<{ groupId: string; addedCount: number; memberCount: number }> {
    return this.http
      .post<ApiSuccessEnvelope<{ groupId: string; addedCount: number; memberCount: number }>>(
        `${this.baseUrl}/${groupId}/members`,
        { contactIds },
      )
      .pipe(map((res) => res.data));
  }

  removeMember(
    groupId: string,
    contactId: string,
  ): Observable<{ groupId: string; contactId: string; removed: boolean; memberCount: number }> {
    return this.http
      .delete<
        ApiSuccessEnvelope<{
          groupId: string;
          contactId: string;
          removed: boolean;
          memberCount: number;
        }>
      >(`${this.baseUrl}/${groupId}/members/${contactId}`)
      .pipe(map((res) => res.data));
  }
}
