import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter, Router, UrlTree } from '@angular/router';
import { firstValueFrom, Observable } from 'rxjs';
import { platformAdminGuard } from './platform-admin.guard';
import { AuthService } from '../services/auth.service';
import { environment } from '../../../environments/environment';

describe('platformAdminGuard', () => {
  let httpMock: HttpTestingController;
  let router: Router;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    });
    httpMock = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
  });

  afterEach(() => {
    httpMock.verify();
  });

  it('redirects unauthenticated users to /login', async () => {
    const resultPromise = firstValueFrom(
      TestBed.runInInjectionContext(() =>
        platformAdminGuard({} as never, { url: '/platform-admin/tenants' } as never),
      ) as Observable<boolean | UrlTree>,
    );

    const req = httpMock.expectOne(`${environment.apiBaseUrl}/auth/me`);
    req.flush({ success: false }, { status: 401, statusText: 'Unauthorized' });

    const result = await resultPromise;
    expect(result instanceof UrlTree).toBe(true);
    expect(router.serializeUrl(result as UrlTree)).toBe(
      '/login?redirect=%2Fplatform-admin%2Ftenants',
    );
  });

  it('redirects non-platform-admin users to /error?reason=forbidden', async () => {
    const authService = TestBed.inject(AuthService);
    authService.user.set({
      id: 'u1',
      email: 'owner@example.com',
      name: 'Owner',
      status: 'ACTIVE',
      isPlatformAdmin: false,
    });
    authService.loaded.set(true);

    const result = await firstValueFrom(
      TestBed.runInInjectionContext(() =>
        platformAdminGuard({} as never, { url: '/platform-admin' } as never),
      ) as Observable<boolean | UrlTree>,
    );

    expect(result instanceof UrlTree).toBe(true);
    expect(router.serializeUrl(result as UrlTree)).toBe('/error?reason=forbidden');
  });

  it('allows authenticated platform admins', async () => {
    const authService = TestBed.inject(AuthService);
    authService.user.set({
      id: 'u2',
      email: 'admin@example.com',
      name: 'Platform Admin',
      status: 'ACTIVE',
      isPlatformAdmin: true,
    });
    authService.loaded.set(true);

    const result = await firstValueFrom(
      TestBed.runInInjectionContext(() =>
        platformAdminGuard({} as never, { url: '/platform-admin' } as never),
      ) as Observable<boolean | UrlTree>,
    );

    expect(result).toBe(true);
  });
});
