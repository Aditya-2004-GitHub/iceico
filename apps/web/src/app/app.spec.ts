import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { App } from './app';
import { routes } from './app.routes';
import { AuthService } from './core/services/auth.service';

describe('App Foundation', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [provideRouter(routes), provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();
  });

  it('bootstraps the root App component', () => {
    const fixture = TestBed.createComponent(App);
    expect(fixture.componentInstance).toBeTruthy();
  });

  it('redirects unauthenticated users from / to /login', async () => {
    const authService = TestBed.inject(AuthService);
    authService.user.set(null);
    authService.loaded.set(true);

    const router = TestBed.inject(Router);
    const fixture = TestBed.createComponent(App);

    await router.navigateByUrl('/');
    fixture.detectChanges();
    await fixture.whenStable();

    expect(router.url).toBe('/login?redirect=%2Fdashboard');
  });

  it('loads the main dashboard route when authenticated', async () => {
    const authService = TestBed.inject(AuthService);
    authService.user.set({
      id: 'user-1',
      email: 'owner@acme-dev.local',
      name: 'Acme Owner',
      status: 'ACTIVE',
      isPlatformAdmin: false,
      activeTenantId: 'tenant-1',
      activeTenantRoleName: 'Tenant Owner',
      activeTenantPermissions: [
        'tenants:manage',
        'team:read',
        'team:manage',
        'whatsapp:manage',
        'contacts:read',
        'contacts:browse',
        'contacts:write',
        'inbox:read_assigned',
        'inbox:read_all',
        'inbox:assign',
        'inbox:manage_status',
        'messages:send',
        'templates:read',
        'templates:manage',
        'campaigns:read',
        'campaigns:write',
      ],
      memberships: [
        {
          membershipId: 'mem-1',
          tenantId: 'tenant-1',
          tenantName: 'Acme Corp (Dev)',
          tenantSlug: 'acme-corp',
          roleName: 'Tenant Owner',
        },
      ],
    });
    authService.loaded.set(true);

    const router = TestBed.inject(Router);
    const fixture = TestBed.createComponent(App);

    await router.navigateByUrl('/');
    fixture.detectChanges();
    await fixture.whenStable();

    expect(router.url).toBe('/dashboard');
    expect(fixture.nativeElement.textContent).toContain('Dashboard');
    expect(fixture.nativeElement.textContent).toContain('owner@acme-dev.local');
  });

  it('renders the 404 not-found page for unknown routes', async () => {
    const router = TestBed.inject(Router);
    const fixture = TestBed.createComponent(App);

    await router.navigateByUrl('/unknown-route');
    fixture.detectChanges();
    await fixture.whenStable();

    expect(fixture.nativeElement.textContent).toContain('Page Not Found');
  });
});
