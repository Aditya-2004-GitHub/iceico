import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { map, Observable } from 'rxjs';
import { environment } from '../../../environments/environment';

export interface TeamRoleItem {
  id: string;
  name: string;
  isSystem: boolean;
  permissions: string[];
}

export interface TeamMemberItem {
  membershipId: string;
  userId: string;
  email: string;
  name: string;
  userStatus: string;
  membershipStatus: 'ACTIVE' | 'INVITED' | 'SUSPENDED';
  roleId: string;
  roleName: string;
  assignedConversationsCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface TeamInvitationItem {
  id: string;
  email: string;
  name: string | null;
  roleId: string;
  roleName: string;
  status: 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';
  invitedByName: string;
  invitedByEmail: string;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface InspectedInvitation {
  status: 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';
  email: string;
  name: string | null;
  tenantName: string;
  roleName: string;
  expiresAt: string;
  requiresAccountCreation: boolean;
}

interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
}

@Injectable({ providedIn: 'root' })
export class TeamService {
  private readonly http = inject(HttpClient);

  listRoles(): Observable<TeamRoleItem[]> {
    return this.http
      .get<ApiSuccessEnvelope<{ roles: TeamRoleItem[] }>>(`${environment.apiBaseUrl}/team/roles`)
      .pipe(map((r) => r.data.roles));
  }

  listMembers(): Observable<TeamMemberItem[]> {
    return this.http
      .get<ApiSuccessEnvelope<{ members: TeamMemberItem[] }>>(
        `${environment.apiBaseUrl}/team/members`,
      )
      .pipe(map((r) => r.data.members));
  }

  listInvitations(): Observable<TeamInvitationItem[]> {
    return this.http
      .get<ApiSuccessEnvelope<{ invitations: TeamInvitationItem[] }>>(
        `${environment.apiBaseUrl}/team/invitations`,
      )
      .pipe(map((r) => r.data.invitations));
  }

  inviteMember(payload: {
    email: string;
    name?: string;
    roleId: string;
  }): Observable<TeamInvitationItem> {
    return this.http
      .post<ApiSuccessEnvelope<{ invitation: TeamInvitationItem }>>(
        `${environment.apiBaseUrl}/team/invitations`,
        payload,
      )
      .pipe(map((r) => r.data.invitation));
  }

  resendInvitation(invitationId: string): Observable<TeamInvitationItem> {
    return this.http
      .post<ApiSuccessEnvelope<{ invitation: TeamInvitationItem }>>(
        `${environment.apiBaseUrl}/team/invitations/${invitationId}/resend`,
        {},
      )
      .pipe(map((r) => r.data.invitation));
  }

  revokeInvitation(invitationId: string): Observable<TeamInvitationItem> {
    return this.http
      .post<ApiSuccessEnvelope<{ invitation: TeamInvitationItem }>>(
        `${environment.apiBaseUrl}/team/invitations/${invitationId}/revoke`,
        {},
      )
      .pipe(map((r) => r.data.invitation));
  }

  updateMemberRole(membershipId: string, roleId: string): Observable<TeamMemberItem> {
    return this.http
      .patch<ApiSuccessEnvelope<{ member: TeamMemberItem }>>(
        `${environment.apiBaseUrl}/team/members/${membershipId}/role`,
        { roleId },
      )
      .pipe(map((r) => r.data.member));
  }

  deactivateMember(membershipId: string): Observable<TeamMemberItem> {
    return this.http
      .post<ApiSuccessEnvelope<{ member: TeamMemberItem }>>(
        `${environment.apiBaseUrl}/team/members/${membershipId}/deactivate`,
        {},
      )
      .pipe(map((r) => r.data.member));
  }

  inspectInvitation(token: string): Observable<InspectedInvitation> {
    return this.http
      .get<ApiSuccessEnvelope<{ invitation: InspectedInvitation }>>(
        `${environment.apiBaseUrl}/team/invitations/inspect`,
        { params: { token } },
      )
      .pipe(map((r) => r.data.invitation));
  }

  acceptInvitation(payload: {
    token: string;
    name?: string;
    password?: string;
  }): Observable<{ userId: string; email: string; name: string; tenantId: string }> {
    return this.http
      .post<
        ApiSuccessEnvelope<{
          accepted: { userId: string; email: string; name: string; tenantId: string };
        }>
      >(`${environment.apiBaseUrl}/team/invitations/accept`, payload)
      .pipe(map((r) => r.data.accepted));
  }
}
