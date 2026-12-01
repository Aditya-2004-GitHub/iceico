import { HttpClient } from '@angular/common/http';
import { inject, Injectable, signal } from '@angular/core';
import { catchError, map, Observable, of, switchMap, tap } from 'rxjs';
import { environment } from '../../../environments/environment';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  status: string;
  isPlatformAdmin: boolean;
}

interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
}

@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly http = inject(HttpClient);
  readonly user = signal<AuthUser | null>(null);
  readonly loaded = signal<boolean>(false);

  loadCurrentUser(): Observable<AuthUser | null> {
    return this.http
      .get<ApiSuccessEnvelope<{ user: AuthUser }>>(`${environment.apiBaseUrl}/auth/me`)
      .pipe(
        map((res) => res.data.user),
        tap((user) => {
          this.user.set(user);
          this.loaded.set(true);
        }),
        catchError(() => {
          this.user.set(null);
          this.loaded.set(true);
          return of(null);
        }),
      );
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
        this.user.set(null);
        this.loaded.set(true);
      }),
      catchError(() => {
        this.user.set(null);
        this.loaded.set(true);
        return of(void 0);
      }),
    );
  }
}
