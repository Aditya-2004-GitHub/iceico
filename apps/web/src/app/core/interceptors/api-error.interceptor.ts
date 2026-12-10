import { HttpContextToken, HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { Router } from '@angular/router';
import { catchError, switchMap, throwError } from 'rxjs';
import { AuthService } from '../services/auth.service';

export const AUTH_RETRIED = new HttpContextToken<boolean>(() => false);
export const CSRF_RETRIED = new HttpContextToken<boolean>(() => false);

const SAFE_CSRF_RETRY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function extractFriendlyApiError(error: HttpErrorResponse): string {
  if (error.status === 0) {
    return 'Unable to reach the server. Please check your internet connection and try again.';
  }
  if (error.status === 401) {
    return 'Please log in to continue.';
  }
  if (error.status === 403 && error.error?.error?.code === 'CSRF_INVALID') {
    return 'Your security session expired. Please try again.';
  }
  if (error.status === 429) {
    return 'Too many requests in a short time. Please wait a moment and try again.';
  }
  const backendMsg = error.error?.error?.message;
  if (typeof backendMsg === 'string' && backendMsg.trim().length > 0) {
    return backendMsg;
  }
  if (error.status >= 500) {
    return 'Something went wrong on our side. Please try again shortly.';
  }
  return 'Request could not be completed. Please try again.';
}

export const apiErrorInterceptor: HttpInterceptorFn = (req, next) => {
  const authService = inject(AuthService);
  const router = inject(Router);

  return next(req).pipe(
    catchError((error: unknown) => {
      if (!(error instanceof HttpErrorResponse)) {
        return throwError(() => error);
      }

      const isAuthEndpoint = req.url.includes('/auth/');
      const isCsrfEndpoint = req.url.includes('/auth/csrf');

      // 1. Recover from stale/missing CSRF token once (before failing)
      if (
        error.status === 403 &&
        error.error?.error?.code === 'CSRF_INVALID' &&
        !isCsrfEndpoint &&
        !req.context.get(CSRF_RETRIED) &&
        SAFE_CSRF_RETRY_METHODS.has(req.method.toUpperCase())
      ) {
        return authService.ensureCsrfToken(true).pipe(
          switchMap((freshToken) => {
            if (!freshToken) {
              return throwError(() => error);
            }
            const retried = req.clone({
              context: req.context.set(CSRF_RETRIED, true),
              headers: req.headers.delete('X-CSRF-Token'),
            });
            return next(retried);
          }),
        );
      }

      // 2. Recover from expired access token once via single-flight refresh
      if (error.status === 401 && !isAuthEndpoint && !req.context.get(AUTH_RETRIED)) {
        return authService.refreshSession().pipe(
          switchMap((refreshed) => {
            if (refreshed) {
              const retried = req.clone({
                context: req.context.set(AUTH_RETRIED, true),
                headers: req.headers.delete('X-CSRF-Token'),
              });
              return next(retried);
            }
            authService.clearSession();
            if (!router.url.startsWith('/login')) {
              void router.navigate(['/login'], {
                queryParams:
                  router.url && router.url !== '/' ? { redirect: router.url } : undefined,
              });
            }
            return throwError(() => error);
          }),
        );
      }

      return throwError(() => error);
    }),
  );
};
