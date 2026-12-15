import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { environment } from '../../../environments/environment';
import { AuthService } from '../../core/services/auth.service';
import { SidebarComponent } from '../../layout/sidebar/sidebar.component';
import { TeamManagementComponent } from './team-management.component';

describe('TeamManagementComponent & Restricted Navigation', () => {
  let httpMock: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TeamManagementComponent, SidebarComponent],
      providers: [provideHttpClient(), provideHttpClientTesting(), provideRouter([])],
    }).compileComponents();

    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('loads roles, members, and invitations and submits a new invite for Tenant Owner', () => {
    const auth = TestBed.inject(AuthService);
    auth.user.set({
      id: 'owner-1',
      email: 'owner@acme.local',
      name: 'Owner',
      status: 'ACTIVE',
      isPlatformAdmin: false,
      activeTenantPermissions: ['team:read', 'team:manage'],
    });

    const fixture = TestBed.createComponent(TeamManagementComponent);
    fixture.detectChanges();

    httpMock.expectOne(`${environment.apiBaseUrl}/team/roles`).flush({
      success: true,
      data: {
        roles: [
          {
            id: 'role-agent',
            name: 'Agent',
            isSystem: true,
            permissions: ['inbox:read_assigned', 'messages:send'],
          },
        ],
      },
    });
    httpMock.expectOne(`${environment.apiBaseUrl}/team/members`).flush({
      success: true,
      data: { members: [] },
    });
    httpMock.expectOne(`${environment.apiBaseUrl}/team/invitations`).flush({
      success: true,
      data: { invitations: [] },
    });

    const comp = fixture.componentInstance;
    comp.inviteEmail = 'priya@acme.local';
    comp.inviteName = 'Priya';
    comp.inviteRoleId = 'role-agent';
    comp.submitInvite();

    const inviteReq = httpMock.expectOne(`${environment.apiBaseUrl}/team/invitations`);
    expect(inviteReq.request.method).toBe('POST');
    expect(inviteReq.request.body).toEqual({
      email: 'priya@acme.local',
      name: 'Priya',
      roleId: 'role-agent',
    });
    inviteReq.flush({
      success: true,
      data: {
        invitation: {
          id: 'inv-1',
          email: 'priya@acme.local',
          name: 'Priya',
          roleId: 'role-agent',
          roleName: 'Agent',
          status: 'PENDING',
          invitedByName: 'Owner',
          invitedByEmail: 'owner@acme.local',
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          acceptedAt: null,
          revokedAt: null,
          createdAt: new Date().toISOString(),
        },
      },
    });

    httpMock
      .expectOne(`${environment.apiBaseUrl}/team/roles`)
      .flush({ success: true, data: { roles: [] } });
    httpMock
      .expectOne(`${environment.apiBaseUrl}/team/members`)
      .flush({ success: true, data: { members: [] } });
    httpMock
      .expectOne(`${environment.apiBaseUrl}/team/invitations`)
      .flush({ success: true, data: { invitations: [] } });
  });

  it('hides restricted navigation items for Agent in SidebarComponent', () => {
    const auth = TestBed.inject(AuthService);
    auth.user.set({
      id: 'agent-1',
      email: 'agent@acme.local',
      name: 'Agent',
      status: 'ACTIVE',
      isPlatformAdmin: false,
      activeTenantPermissions: [
        'contacts:read',
        'inbox:read_assigned',
        'inbox:manage_status',
        'messages:send',
      ],
    });

    const fixture = TestBed.createComponent(SidebarComponent);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Shared Inbox');
    expect(text).not.toContain('Campaigns');
    expect(text).not.toContain('Templates');
    expect(text).not.toContain('WhatsApp Setup');
    expect(text).not.toContain('Team Management');
    expect(text).not.toContain('Contacts');
  });

  it('routes platform admin without active tenant to /platform-admin and agent to /inbox', () => {
    const auth = TestBed.inject(AuthService);
    auth.user.set({
      id: 'pa-1',
      email: 'platform-admin@dev.local',
      name: 'Dev Platform Admin',
      status: 'ACTIVE',
      isPlatformAdmin: true,
      activeTenantId: null,
      activeTenantPermissions: [],
    });
    expect(auth.defaultRoute()).toBe('/platform-admin');

    auth.user.set({
      id: 'agent-1',
      email: 'agent@acme.local',
      name: 'Agent',
      status: 'ACTIVE',
      isPlatformAdmin: false,
      activeTenantId: 'tenant-1',
      activeTenantPermissions: ['inbox:read_assigned', 'messages:send'],
    });
    expect(auth.defaultRoute()).toBe('/inbox');
  });
});
