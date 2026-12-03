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
  memberships?: TenantMembershipSummary[];
}

interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
}

function hasCsrfCookie(): boolean {
  return typeof document !== 'undefined' && document.cookie.includes('wa_csrf=');
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly http = inject(HttpClient);
  private inFlightRefresh$: Observable<boolean> | null = null;

  readonly user = signal<AuthUser | null>(null);
  readonly loaded = signal<boolean>(false);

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
        if (err instanceof HttpErrorResponse && err.status === 401 && hasCsrfCookie()) {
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
    if (!hasCsrfCookie()) {
      return of(false);
    }
    if (!this.inFlightRefresh$) {
      this.inFlightRefresh$ = this.http
        .post<ApiSuccessEnvelope<unknown>>(`${environment.apiBaseUrl}/auth/refresh`, {})
        .pipe(
          map(() => true),
          catchError(() => of(false)),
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
      .pipe(switchMap(() => this.loadCurrentUser()));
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
  }
}
