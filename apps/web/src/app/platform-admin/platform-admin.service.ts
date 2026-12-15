import { HttpClient, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { map, Observable } from 'rxjs';
import { environment } from '../../environments/environment';
import type {
  AddTenantOwnerRequest,
  AddTenantOwnerResponse,
  CreateBusinessWorkspaceRequest,
  CreateBusinessWorkspaceResponse,
  ListMembershipsQuery,
  ListTenantsQuery,
  PaginatedResponse,
  PlatformAdminOverview,
  PlatformTenantDetail,
  PlatformTenantMembership,
  PlatformTenantSummary,
  TransferOwnershipRequest,
  TransferOwnershipResponse,
} from './platform-admin.models';

interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
}

@Injectable({ providedIn: 'root' })
export class PlatformAdminService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiBaseUrl}/platform-admin`;

  getOverview(): Observable<PlatformAdminOverview> {
    return this.http
      .get<ApiSuccessEnvelope<PlatformAdminOverview>>(`${this.baseUrl}/overview`)
      .pipe(map((res) => res.data));
  }

  listTenants(query: ListTenantsQuery = {}): Observable<PaginatedResponse<PlatformTenantSummary>> {
    let params = new HttpParams();
    if (query.page) params = params.set('page', query.page);
    if (query.pageSize) params = params.set('pageSize', query.pageSize);
    if (query.search?.trim()) params = params.set('search', query.search.trim());
    if (query.status) params = params.set('status', query.status);
    if (query.sortBy) params = params.set('sortBy', query.sortBy);
    if (query.sortOrder) params = params.set('sortOrder', query.sortOrder);

    return this.http
      .get<ApiSuccessEnvelope<PaginatedResponse<PlatformTenantSummary>>>(
        `${this.baseUrl}/tenants`,
        { params },
      )
      .pipe(map((res) => res.data));
  }

  getTenantDetails(tenantId: string): Observable<PlatformTenantDetail> {
    return this.http
      .get<ApiSuccessEnvelope<{ tenant: PlatformTenantDetail }>>(
        `${this.baseUrl}/tenants/${tenantId}`,
      )
      .pipe(map((res) => res.data.tenant));
  }

  updateTenantStatus(
    tenantId: string,
    status: 'ACTIVE' | 'SUSPENDED',
    reason: string,
  ): Observable<PlatformTenantSummary> {
    return this.http
      .patch<ApiSuccessEnvelope<{ tenant: PlatformTenantSummary }>>(
        `${this.baseUrl}/tenants/${tenantId}/status`,
        { status, reason },
      )
      .pipe(map((res) => res.data.tenant));
  }

  listTenantMemberships(
    tenantId: string,
    query: ListMembershipsQuery = {},
  ): Observable<PaginatedResponse<PlatformTenantMembership>> {
    let params = new HttpParams();
    if (query.page) params = params.set('page', query.page);
    if (query.pageSize) params = params.set('pageSize', query.pageSize);
    if (query.status) params = params.set('status', query.status);

    return this.http
      .get<ApiSuccessEnvelope<PaginatedResponse<PlatformTenantMembership>>>(
        `${this.baseUrl}/tenants/${tenantId}/memberships`,
        { params },
      )
      .pipe(map((res) => res.data));
  }

  updateMembershipStatus(
    tenantId: string,
    membershipId: string,
    status: 'ACTIVE' | 'SUSPENDED',
    reason: string,
  ): Observable<PlatformTenantMembership> {
    return this.http
      .patch<ApiSuccessEnvelope<{ membership: PlatformTenantMembership }>>(
        `${this.baseUrl}/tenants/${tenantId}/memberships/${membershipId}/status`,
        { status, reason },
      )
      .pipe(map((res) => res.data.membership));
  }

  removeMembership(
    tenantId: string,
    membershipId: string,
    reason: string,
  ): Observable<{ removed: true; membershipId: string; tenantId: string }> {
    return this.http
      .request<ApiSuccessEnvelope<{ removed: true; membershipId: string; tenantId: string }>>(
        'DELETE',
        `${this.baseUrl}/tenants/${tenantId}/memberships/${membershipId}`,
        { body: { reason } },
      )
      .pipe(map((res) => res.data));
  }

  createBusinessWorkspace(
    payload: CreateBusinessWorkspaceRequest,
  ): Observable<CreateBusinessWorkspaceResponse> {
    return this.http
      .post<{ data: CreateBusinessWorkspaceResponse }>(`${this.baseUrl}/tenants`, payload)
      .pipe(map((response) => response.data));
  }

  deleteBusinessWorkspace(
    tenantId: string,
    reason: string,
  ): Observable<{ deleted: true; tenantId: string; businessName: string; slug: string }> {
    return this.http
      .delete<{
        data: { deleted: true; tenantId: string; businessName: string; slug: string };
      }>(`${this.baseUrl}/tenants/${tenantId}`, { body: { reason } })
      .pipe(map((response) => response.data));
  }

  addTenantOwner(
    tenantId: string,
    payload: AddTenantOwnerRequest,
  ): Observable<AddTenantOwnerResponse> {
    return this.http
      .post<ApiSuccessEnvelope<AddTenantOwnerResponse>>(
        `${this.baseUrl}/tenants/${tenantId}/owners`,
        payload,
      )
      .pipe(map((res) => res.data));
  }

  transferOwnership(
    tenantId: string,
    payload: TransferOwnershipRequest,
  ): Observable<TransferOwnershipResponse> {
    return this.http
      .post<ApiSuccessEnvelope<TransferOwnershipResponse>>(
        `${this.baseUrl}/tenants/${tenantId}/owners/transfer`,
        payload,
      )
      .pipe(map((res) => res.data));
  }

  removeTenantOwner(
    tenantId: string,
    membershipId: string,
    reason: string,
  ): Observable<{ removed: true; membershipId: string; tenantId: string }> {
    return this.http
      .request<ApiSuccessEnvelope<{ removed: true; membershipId: string; tenantId: string }>>(
        'DELETE',
        `${this.baseUrl}/tenants/${tenantId}/owners/${membershipId}`,
        { body: { reason } },
      )
      .pipe(map((res) => res.data));
  }
}
