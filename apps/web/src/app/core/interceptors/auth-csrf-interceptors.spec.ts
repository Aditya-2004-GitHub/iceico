import { HttpClient, provideHttpClient, withInterceptors } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { vi } from 'vitest';
import { environment } from '../../../environments/environment';
import { AuthService } from '../services/auth.service';
import { apiErrorInterceptor } from './api-error.interceptor';
import { credentialsCsrfInterceptor } from './credentials-csrf.interceptor';

describe('Auth & CSRF Interceptors Reliability', () => {
  let http: HttpClient;
  let httpMock: HttpTestingController;
  let authService: AuthService;
  let router: Router;

  beforeEach(() => {
    document.cookie = 'wa_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';

    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: 'login', children: [] }]),
        provideHttpClient(withInterceptors([apiErrorInterceptor, credentialsCsrfInterceptor])),
        provideHttpClientTesting(),
      ],
    });

    http = TestBed.inject(HttpClient);
    httpMock = TestBed.inject(HttpTestingController);
    authService = TestBed.inject(AuthService);
    router = TestBed.inject(Router);
  });

  afterEach(() => {
    httpMock.verify();
    document.cookie = 'wa_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  });

  it('acquires CSRF token once for concurrent state-changing requests when cookie is missing', () => {
    const results: unknown[] = [];
    http
      .post(`${environment.apiBaseUrl}/contacts`, { name: 'A' })
      .subscribe((r) => results.push(r));
    http
      .post(`${environment.apiBaseUrl}/contacts`, { name: 'B' })
      .subscribe((r) => results.push(r));

    const csrfReqs = httpMock.match(`${environment.apiBaseUrl}/auth/csrf`);
    expect(csrfReqs).toHaveLength(1);
    csrfReqs[0]!.flush({ success: true, data: { csrfToken: 'csrf_token_1234567890' } });

    const postReqs = httpMock.match(`${environment.apiBaseUrl}/contacts`);
    expect(postReqs).toHaveLength(2);
    for (const req of postReqs) {
      expect(req.request.withCredentials).toBe(true);
      expect(req.request.headers.get('X-CSRF-Token')).toBe('csrf_token_1234567890');
      req.flush({ success: true, data: { ok: true } });
    }
    expect(results).toHaveLength(2);
  });

  it('recovers from 403 CSRF_INVALID once by rotating CSRF token and avoids infinite loops', () => {
    document.cookie = 'wa_csrf=stale_token_1234567890; path=/';

    let responseData: unknown;
    http.post(`${environment.apiBaseUrl}/groups`, { name: 'VIP' }).subscribe((r) => {
      responseData = r;
    });

    const firstReq = httpMock.expectOne(`${environment.apiBaseUrl}/groups`);
    expect(firstReq.request.headers.get('X-CSRF-Token')).toBe('stale_token_1234567890');
    firstReq.flush(
      { success: false, error: { code: 'CSRF_INVALID', message: 'Invalid or missing CSRF token' } },
      { status: 403, statusText: 'Forbidden' },
    );

    const rotateReq = httpMock.expectOne(`${environment.apiBaseUrl}/auth/csrf?rotate=1`);
    document.cookie = 'wa_csrf=fresh_token_0987654321; path=/';
    rotateReq.flush({ success: true, data: { csrfToken: 'fresh_token_0987654321' } });

    const retriedReq = httpMock.expectOne(`${environment.apiBaseUrl}/groups`);
    expect(retriedReq.request.headers.get('X-CSRF-Token')).toBe('fresh_token_0987654321');
    retriedReq.flush({ success: true, data: { id: 'g-1' } });

    expect(responseData).toEqual({ success: true, data: { id: 'g-1' } });
  });

  it('runs a single refresh for concurrent 401s and retries with updated CSRF token', () => {
    document.cookie = 'wa_csrf=old_csrf_1234567890; path=/';

    const responses: unknown[] = [];
    http.get(`${environment.apiBaseUrl}/contacts`).subscribe((r) => responses.push(r));
    http.post(`${environment.apiBaseUrl}/messages/text`, { body: 'Hi' }).subscribe((r) => {
      responses.push(r);
    });

    const getReq = httpMock.expectOne(`${environment.apiBaseUrl}/contacts`);
    const postReq = httpMock.expectOne(`${environment.apiBaseUrl}/messages/text`);

    getReq.flush(
      { success: false, error: { code: 'UNAUTHORIZED' } },
      { status: 401, statusText: 'Unauthorized' },
    );
    postReq.flush(
      { success: false, error: { code: 'UNAUTHORIZED' } },
      { status: 401, statusText: 'Unauthorized' },
    );

    const refreshReqs = httpMock.match(`${environment.apiBaseUrl}/auth/refresh`);
    expect(refreshReqs).toHaveLength(1);
    document.cookie = 'wa_csrf=rotated_csrf_abcdef1234; path=/';
    refreshReqs[0]!.flush({ success: true, data: { sessionId: 's-1' } });

    const retriedGet = httpMock.expectOne(`${environment.apiBaseUrl}/contacts`);
    const retriedPost = httpMock.expectOne(`${environment.apiBaseUrl}/messages/text`);
    expect(retriedPost.request.headers.get('X-CSRF-Token')).toBe('rotated_csrf_abcdef1234');

    retriedGet.flush({ success: true, data: { items: [] } });
    retriedPost.flush({ success: true, data: { message: { id: 'm-1' } } });
    expect(responses).toHaveLength(2);
  });

  it('clears session and redirects to /login when refresh fails on expired token', () => {
    document.cookie = 'wa_csrf=csrf_token_1234567890; path=/';
    authService.user.set({
      id: 'u-1',
      email: 'owner@acme-dev.local',
      name: 'Owner',
      status: 'ACTIVE',
      isPlatformAdmin: false,
    });
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    let failedStatus = 0;
    http.get(`${environment.apiBaseUrl}/contacts`).subscribe({
      error: (err) => {
        failedStatus = err.status;
      },
    });

    httpMock
      .expectOne(`${environment.apiBaseUrl}/contacts`)
      .flush({}, { status: 401, statusText: 'Unauthorized' });

    httpMock
      .expectOne(`${environment.apiBaseUrl}/auth/refresh`)
      .flush({}, { status: 401, statusText: 'Unauthorized' });

    expect(failedStatus).toBe(401);
    expect(authService.user()).toBeNull();
    expect(navSpy).toHaveBeenCalledWith(['/login'], expect.any(Object));
  });
});
