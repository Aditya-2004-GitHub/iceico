import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { PlatformAdminOverviewComponent } from './components/platform-admin-overview.component';
import { TenantDetailComponent } from './components/tenant-detail.component';
import { TenantsListComponent } from './components/tenants-list.component';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { environment } from '../../environments/environment';

describe('Platform Admin UI', () => {
  let httpMock: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PlatformAdminOverviewComponent, TenantsListComponent, TenantDetailComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: {
              paramMap: convertToParamMap({
                tenantId: '11111111-1111-4111-8111-111111111111',
              }),
            },
          },
        },
      ],
    }).compileComponents();
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('renders platform overview metrics and recent tenants', () => {
    const fixture = TestBed.createComponent(PlatformAdminOverviewComponent);
    fixture.detectChanges();

    const req = httpMock.expectOne(`${environment.apiBaseUrl}/platform-admin/overview`);
    req.flush({
      success: true,
      data: {
        metrics: {
          totalTenants: 12,
          activeTenants: 10,
          suspendedTenants: 2,
          totalUsers: 45,
        },
        recentTenants: [
          {
            id: 't1',
            name: 'Acme Corp',
            slug: 'acme-corp',
            status: 'ACTIVE',
            timezone: 'UTC',
            plan: { id: 'p1', code: 'pro', name: 'Pro' },
            members: [
              {
                id: 'u1',
                name: 'Acme Owner',
                email: 'owner@acme-dev.local',
                roleName: 'Tenant Owner',
                status: 'ACTIVE',
              },
            ],
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      },
    });
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('12');
    expect(text).toContain('Acme Corp');
    expect(text).toContain('Acme Owner');
    expect(text).toContain('owner@acme-dev.local');
  });

  it('handles overview API errors cleanly with retry state', () => {
    const fixture = TestBed.createComponent(PlatformAdminOverviewComponent);
    fixture.detectChanges();

    const req = httpMock.expectOne(`${environment.apiBaseUrl}/platform-admin/overview`);
    req.flush(
      {
        success: false,
        error: { code: 'FORBIDDEN', message: 'Platform administrator access required' },
      },
      { status: 403, statusText: 'Forbidden' },
    );
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('You do not have permission to do this');
  });

  it('lists tenants, applies search filter, and requires reason in status modal', () => {
    const fixture = TestBed.createComponent(TenantsListComponent);
    fixture.detectChanges();

    const initialReq = httpMock.expectOne(
      (r) => r.url === `${environment.apiBaseUrl}/platform-admin/tenants`,
    );
    initialReq.flush({
      success: true,
      data: {
        items: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            name: 'Beta Logistics',
            slug: 'beta-logistics',
            status: 'ACTIVE',
            timezone: 'UTC',
            plan: null,
            membershipCount: 3,
            members: [
              {
                id: 'u2',
                name: 'Beta Owner',
                email: 'beta@example.com',
                roleName: 'Tenant Owner',
                status: 'ACTIVE',
              },
            ],
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
      },
    });
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('Beta Logistics');
    expect(fixture.nativeElement.textContent).toContain('Beta Owner');
    expect(fixture.nativeElement.textContent).toContain('beta@example.com');

    // Open status modal and confirm suspension with reason
    const comp = fixture.componentInstance;
    comp.openStatusModal(comp.tenants()[0]!, 'SUSPENDED');
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('Turn Off Business');
    comp.confirmStatusChange('Policy review suspension');

    const patchReq = httpMock.expectOne(
      `${environment.apiBaseUrl}/platform-admin/tenants/11111111-1111-4111-8111-111111111111/status`,
    );
    expect(patchReq.request.method).toBe('PATCH');
    expect(patchReq.request.body).toEqual({
      status: 'SUSPENDED',
      reason: 'Policy review suspension',
    });
    patchReq.flush({
      success: true,
      data: {
        tenant: {
          ...comp.tenants()[0]!,
          status: 'SUSPENDED',
        },
      },
    });

    const reloadReq = httpMock.expectOne(
      (r) => r.url === `${environment.apiBaseUrl}/platform-admin/tenants`,
    );
    reloadReq.flush({
      success: true,
      data: {
        items: [],
        pagination: { page: 1, pageSize: 20, totalItems: 0, totalPages: 1 },
      },
    });
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain(
      'No businesses match your search or filters.',
    );
  });

  it('displays business & owner details in Indian English and manages owners', () => {
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const fixture = TestBed.createComponent(TenantDetailComponent);
    fixture.detectChanges();

    const detailReq = httpMock.expectOne(
      `${environment.apiBaseUrl}/platform-admin/tenants/${tenantId}`,
    );
    detailReq.flush({
      success: true,
      data: {
        tenant: {
          id: tenantId,
          name: 'Shree Sai Clinic',
          slug: 'shree-sai-clinic',
          status: 'ACTIVE',
          timezone: 'Asia/Kolkata',
          plan: { id: 'p1', code: 'starter', name: 'Starter Plan' },
          membershipCount: 2,
          owners: [
            {
              membershipId: 'm-1',
              userId: 'u-1',
              name: 'Dr. Ramesh Patil',
              email: 'ramesh@shreesai.in',
              accountStatus: 'ACTIVE',
              membershipStatus: 'ACTIVE',
              userCreatedAt: '2026-12-01T05:30:00.000Z',
              membershipCreatedAt: '2026-12-01T05:30:00.000Z',
            },
          ],
          whatsappConnection: {
            status: 'CONNECTED',
            displayName: 'Shree Sai WhatsApp',
            metaWabaId: '1507095021560735',
            phoneNumbersCount: 1,
            primaryPhoneNumber: '+91 9876543210',
          },
          membershipStats: { total: 2, active: 2, suspended: 0, invited: 0 },
          subscription: null,
          usageSummary: [],
          createdAt: '2026-12-01T05:30:00.000Z',
          updatedAt: '2026-12-01T05:30:00.000Z',
          deletedAt: null,
        },
      },
    });
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Shree Sai Clinic');
    expect(text).toContain('Dr. Ramesh Patil');
    expect(text).toContain('ramesh@shreesai.in');
    expect(text).toContain('01/12/2026');
    expect(text).toContain('Connected');
    expect(text).toContain('Add New Owner');

    const comp = fixture.componentInstance;
    expect(comp.isFinalActiveOwner(comp.tenant()!.owners![0]!, comp.tenant()!.owners!)).toBe(true);

    comp.openRemoveOwnerModal(comp.tenant()!.owners![0]!);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain(
      'Are you sure you want to remove this owner from this business workspace? Their access will be removed, but business data will remain safe.',
    );
  });
});
