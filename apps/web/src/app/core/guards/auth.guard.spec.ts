import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router, UrlTree, type GuardResult } from '@angular/router';
import { firstValueFrom, type Observable } from 'rxjs';
import { authGuard } from './auth.guard';
import { apiErrorInterceptor } from '../interceptors/api-error.interceptor';
import { credentialsCsrfInterceptor } from '../interceptors/credentials-csrf.interceptor';
import { AuthService } from '../services/auth.service';
import { environment } from '../../../environments/environment';

describe('Frontend Authentication Guard, Session Refresh & Logout', () => {
  let httpMock: HttpTestingController;
  let authService: AuthService;
  let router: Router;
  let http: HttpClient;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          { path: 'login', children: [] },
          { path: 'messages', children: [] },
        ]),
        provideHttpClient(withInterceptors([credentialsCsrfInterceptor, apiErrorInterceptor])),
        provideHttpClientTesting(),
      ],
    });
    httpMock = TestBed.inject(HttpTestingController);
    authService = TestBed.inject(AuthService);
    router = TestBed.inject(Router);
    http = TestBed.inject(HttpClient);
    document.cookie = 'wa_csrf=; Max-Age=0; path=/';
  });

  afterEach(() => {
    document.cookie = 'wa_csrf=; Max-Age=0; path=/';
    httpMock.verify();
  });

  it('restores session via /auth/me and allows authGuard', async () => {
    const guardObs = TestBed.runInInjectionContext(() =>
      authGuard({} as never, { url: '/messages' } as never),
    );
    const resultPromise = firstValueFrom(guardObs as Observable<GuardResult>);

    const meReq = httpMock.expectOne(`${environment.apiBaseUrl}/auth/me`);
    expect(meReq.request.withCredentials).toBe(true);
    meReq.flush({
      success: true,
      data: {
        user: {
          id: 'u1',
          email: 'owner@acme-dev.local',
          name: 'Acme Owner',
          status: 'ACTIVE',
          isPlatformAdmin: false,
          activeTenantId: 't1',
        },
      },
    });

    const result = await resultPromise;
    expect(result).toBe(true);
    expect(authService.user()?.email).toBe('owner@acme-dev.local');
  });

  it('redirects unauthenticated users to /login with redirect query param', async () => {
    const guardObs = TestBed.runInInjectionContext(() =>
      authGuard({} as never, { url: '/contacts' } as never),
    );
    const resultPromise = firstValueFrom(guardObs as Observable<GuardResult>);

    const meReq = httpMock.expectOne(`${environment.apiBaseUrl}/auth/me`);
    meReq.flush(
      { error: { message: 'Authentication required' } },
      { status: 401, statusText: 'Unauthorized' },
    );

    const result = await resultPromise;
    expect(result instanceof UrlTree).toBe(true);
    expect(router.serializeUrl(result as UrlTree)).toBe('/login?redirect=%2Fcontacts');
  });

  it('retries failed 401 API request once after refreshing session with CSRF header', async () => {
    document.cookie = 'wa_csrf=csrf_token_123; path=/';

    const obs = http.get<{ ok: boolean }>(`${environment.apiBaseUrl}/messages`);
    const resPromise = firstValueFrom(obs);

    const firstReq = httpMock.expectOne(`${environment.apiBaseUrl}/messages`);
    firstReq.flush(
      { error: { message: 'Authentication required' } },
      { status: 401, statusText: 'Unauthorized' },
    );

    const refreshReq = httpMock.expectOne(`${environment.apiBaseUrl}/auth/refresh`);
    expect(refreshReq.request.method).toBe('POST');
    expect(refreshReq.request.withCredentials).toBe(true);
    expect(refreshReq.request.headers.get('X-CSRF-Token')).toBe('csrf_token_123');
    refreshReq.flush({ success: true, data: { sessionId: 's2' } });

    const retryReq = httpMock.expectOne(`${environment.apiBaseUrl}/messages`);
    retryReq.flush({ ok: true });

    expect(await resPromise).toEqual({ ok: true });
  });

  it('clears user state on logout', async () => {
    document.cookie = 'wa_csrf=csrf_token_123; path=/';
    authService.user.set({
      id: 'u1',
      email: 'owner@acme-dev.local',
      name: 'Acme Owner',
      status: 'ACTIVE',
      isPlatformAdmin: false,
    });
    authService.loaded.set(true);

    const logoutPromise = firstValueFrom(authService.logout());
    const logoutReq = httpMock.expectOne(`${environment.apiBaseUrl}/auth/logout`);
    expect(logoutReq.request.headers.get('X-CSRF-Token')).toBe('csrf_token_123');
    logoutReq.flush({ success: true, data: { message: 'Logged out.' } });

    await logoutPromise;
    expect(authService.user()).toBeNull();

    const guardAfterLogout = TestBed.runInInjectionContext(() =>
      authGuard({} as never, { url: '/dashboard' } as never),
    );
    const guardResult = await firstValueFrom(guardAfterLogout as Observable<GuardResult>);
    expect(guardResult instanceof UrlTree).toBe(true);
    expect(router.serializeUrl(guardResult as UrlTree)).toBe('/login?redirect=%2Fdashboard');
  });

  it('deduplicates concurrent 401 responses into a single refresh request and retries both', async () => {
    document.cookie = 'wa_csrf=csrf_token_123; path=/';

    const p1 = firstValueFrom(http.get<{ a: number }>(`${environment.apiBaseUrl}/contacts`));
    const p2 = firstValueFrom(http.get<{ b: number }>(`${environment.apiBaseUrl}/messages`));

    const req1 = httpMock.expectOne(`${environment.apiBaseUrl}/contacts`);
    const req2 = httpMock.expectOne(`${environment.apiBaseUrl}/messages`);
    req1.flush(
      { error: { message: 'Authentication required' } },
      { status: 401, statusText: 'Unauthorized' },
    );
    req2.flush(
      { error: { message: 'Authentication required' } },
      { status: 401, statusText: 'Unauthorized' },
    );

    const refreshReqs = httpMock.match(`${environment.apiBaseUrl}/auth/refresh`);
    expect(refreshReqs.length).toBe(1);
    refreshReqs[0]!.flush({ success: true, data: { sessionId: 's3' } });

    const retry1 = httpMock.expectOne(`${environment.apiBaseUrl}/contacts`);
    const retry2 = httpMock.expectOne(`${environment.apiBaseUrl}/messages`);
    retry1.flush({ a: 1 });
    retry2.flush({ b: 2 });

    expect(await Promise.all([p1, p2])).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('clears auth state and redirects to /login when refresh fails on 401', async () => {
    document.cookie = 'wa_csrf=csrf_token_123; path=/';
    authService.user.set({
      id: 'u1',
      email: 'owner@acme-dev.local',
      name: 'Acme Owner',
      status: 'ACTIVE',
      isPlatformAdmin: false,
    });
    authService.loaded.set(true);

    const reqPromise = firstValueFrom(http.get(`${environment.apiBaseUrl}/messages`)).catch(
      (err) => err,
    );

    const firstReq = httpMock.expectOne(`${environment.apiBaseUrl}/messages`);
    firstReq.flush(
      { error: { message: 'Session invalid' } },
      { status: 401, statusText: 'Unauthorized' },
    );

    const refreshReq = httpMock.expectOne(`${environment.apiBaseUrl}/auth/refresh`);
    refreshReq.flush(
      { error: { message: 'Refresh revoked' } },
      { status: 401, statusText: 'Unauthorized' },
    );

    const result = await reqPromise;
    expect(result.status).toBe(401);
    expect(authService.user()).toBeNull();
  });
});
