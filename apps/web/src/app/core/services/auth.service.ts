import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { inject, Injectable, signal } from '@angular/core';
import { catchError, finalize, map, Observable, of, shareReplay, switchMap, tap } from 'rxjs';
import { environment } from '../../../environments/environment';

export interface TenantMembershipSummary {
  membershipId: string;
  tenantId: string;
  tenantName: string;
  tenantSlug: string;
  roleName: string;
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  status: string;
  isPlatformAdmin: boolean;
  activeTenantId?: string | null;
  activeTenantRoleName?: string | null;
  activeTenantPermissions?: string[];
  memberships?: TenantMembershipSummary[];
}

interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
}

export function readCsrfCookie(): string | null {
  if (typeof document === 'undefined' || !document.cookie) {
    return null;
  }
  const prefix = 'wa_csrf=';
  for (const part of document.cookie.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const value = decodeURIComponent(trimmed.slice(prefix.length));
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly http = inject(HttpClient);
  private inFlightRefresh$: Observable<boolean> | null = null;
  private inFlightCsrf$: Observable<string | null> | null = null;
  private fallbackCsrfToken: string | null = null;

  readonly user = signal<AuthUser | null>(null);
  readonly loaded = signal<boolean>(false);

  hasPermission(permissionKey: string): boolean {
    const perms = this.user()?.activeTenantPermissions;
    if (!perms) return false;
    return perms.includes(permissionKey);
  }

  hasAnyPermission(...permissionKeys: string[]): boolean {
    const perms = this.user()?.activeTenantPermissions;
    if (!perms) return false;
    return permissionKeys.some((key) => perms.includes(key));
  }

  defaultRoute(): string {
    const current = this.user();
    if (current?.isPlatformAdmin && !current.activeTenantId) {
      return '/platform-admin';
    }
    if (this.hasAnyPermission('campaigns:read', 'contacts:browse', 'tenants:manage')) {
      return '/dashboard';
    }
    if (this.hasAnyPermission('inbox:read_assigned', 'inbox:read_all')) {
      return '/inbox';
    }
    if (this.hasPermission('team:read')) {
      return '/settings/team';
    }
    if (current?.isPlatformAdmin) {
      return '/platform-admin';
    }
    return '/error';
  }

  getCurrentCsrfToken(): string | null {
    return readCsrfCookie() ?? this.fallbackCsrfToken;
  }

  ensureCsrfToken(forceRefresh = false): Observable<string | null> {
    if (!forceRefresh) {
      const existing = readCsrfCookie();
      if (existing) {
        this.fallbackCsrfToken = existing;
        return of(existing);
      }
    }

    if (!this.inFlightCsrf$) {
      const url = forceRefresh
        ? `${environment.apiBaseUrl}/auth/csrf?rotate=1`
        : `${environment.apiBaseUrl}/auth/csrf`;
      this.inFlightCsrf$ = this.http.get<ApiSuccessEnvelope<{ csrfToken: string }>>(url).pipe(
        map((res) => res.data.csrfToken || null),
        tap((token) => {
          if (token) {
            this.fallbackCsrfToken = token;
          }
        }),
        catchError(() => of(null)),
        finalize(() => {
          this.inFlightCsrf$ = null;
        }),
        shareReplay(1),
      );
    }

    return this.inFlightCsrf$;
  }

  private fetchProfile(): Observable<AuthUser | null> {
    return this.http
      .get<ApiSuccessEnvelope<{ user: AuthUser }>>(`${environment.apiBaseUrl}/auth/me`)
      .pipe(
        map((res) => res.data.user),
        tap((user) => {
          this.user.set(user);
          this.loaded.set(true);
        }),
      );
  }

  loadCurrentUser(): Observable<AuthUser | null> {
    return this.fetchProfile().pipe(
      catchError((err: unknown) => {
        if (err instanceof HttpErrorResponse && err.status === 401 && this.getCurrentCsrfToken()) {
          return this.refreshSession().pipe(
            switchMap((refreshed) => (refreshed ? this.fetchProfile() : of(null))),
            catchError(() => {
              this.clearSession();
              return of(null);
            }),
          );
        }
        this.clearSession();
        return of(null);
      }),
    );
  }

  refreshSession(): Observable<boolean> {
    if (!this.getCurrentCsrfToken()) {
      return of(false);
    }
    if (!this.inFlightRefresh$) {
      this.inFlightRefresh$ = this.http
        .post<ApiSuccessEnvelope<unknown>>(`${environment.apiBaseUrl}/auth/refresh`, {})
        .pipe(
          map(() => true),
          catchError((err: unknown) => {
            if (
              err instanceof HttpErrorResponse &&
              err.status === 403 &&
              err.error?.error?.code === 'CSRF_INVALID'
            ) {
              return this.ensureCsrfToken(true).pipe(
                switchMap((fresh) => {
                  if (!fresh) {
                    return of(false);
                  }
                  return this.http
                    .post<ApiSuccessEnvelope<unknown>>(`${environment.apiBaseUrl}/auth/refresh`, {})
                    .pipe(
                      map(() => true),
                      catchError(() => of(false)),
                    );
                }),
              );
            }
            return of(false);
          }),
          tap((ok) => {
            if (ok) {
              const cookieToken = readCsrfCookie();
              if (cookieToken) {
                this.fallbackCsrfToken = cookieToken;
              }
            }
          }),
          finalize(() => {
            this.inFlightRefresh$ = null;
          }),
          shareReplay(1),
        );
    }
    return this.inFlightRefresh$;
  }

  login(email: string, password: string): Observable<AuthUser | null> {
    return this.http
      .post<ApiSuccessEnvelope<unknown>>(`${environment.apiBaseUrl}/auth/login`, {
        email,
        password,
      })
      .pipe(
        tap(() => {
          const cookieToken = readCsrfCookie();
          if (cookieToken) {
            this.fallbackCsrfToken = cookieToken;
          }
        }),
        switchMap(() => this.ensureCsrfToken(false)),
        switchMap(() => this.loadCurrentUser()),
      );
  }

  logout(): Observable<void> {
    return this.http.post<void>(`${environment.apiBaseUrl}/auth/logout`, {}).pipe(
      tap(() => {
        this.clearSession();
      }),
      catchError(() => {
        this.clearSession();
        return of(void 0);
      }),
    );
  }

  clearSession(): void {
    this.user.set(null);
    this.loaded.set(true);
    this.fallbackCsrfToken = null;
  }
}
