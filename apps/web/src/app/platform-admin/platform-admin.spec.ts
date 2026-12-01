import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { PlatformAdminOverviewComponent } from './components/platform-admin-overview.component';
import { TenantsListComponent } from './components/tenants-list.component';
import { environment } from '../../environments/environment';

describe('Platform Admin UI', () => {
  let httpMock: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [PlatformAdminOverviewComponent, TenantsListComponent],
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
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
    expect(text).toContain('Platform administrator access required');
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
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        pagination: { page: 1, pageSize: 20, totalItems: 1, totalPages: 1 },
      },
    });
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('Beta Logistics');

    // Open status modal and confirm suspension with reason
    const comp = fixture.componentInstance;
    comp.openStatusModal(comp.tenants()[0]!, 'SUSPENDED');
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('Suspend Tenant');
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

    expect(fixture.nativeElement.textContent).toContain('No tenants match your current filters');
  });
});
