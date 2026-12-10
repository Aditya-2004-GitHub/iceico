import { HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { switchMap } from 'rxjs';
import { environment } from '../../../environments/environment';
import { AuthService } from '../services/auth.service';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const PUBLIC_AUTH_NO_CSRF = [
  '/auth/login',
  '/auth/register',
  '/auth/verify-email',
  '/auth/resend-verification',
  '/auth/forgot-password',
  '/auth/reset-password',
];

export const credentialsCsrfInterceptor: HttpInterceptorFn = (req, next) => {
  const isApiRequest = req.url.startsWith(environment.apiBaseUrl) || req.url.startsWith('/api/');
  if (!isApiRequest) {
    return next(req);
  }

  const isMutating = MUTATING_METHODS.has(req.method.toUpperCase());
  const isPublicAuth = PUBLIC_AUTH_NO_CSRF.some((path) => req.url.includes(path));

  if (!isMutating || isPublicAuth) {
    return next(req.clone({ withCredentials: true }));
  }

  const authService = inject(AuthService);
  const currentToken = authService.getCurrentCsrfToken();
  if (currentToken) {
    return next(
      req.clone({
        withCredentials: true,
        headers: req.headers.set('X-CSRF-Token', currentToken),
      }),
    );
  }

  return authService.ensureCsrfToken(false).pipe(
    switchMap((fetchedToken) => {
      const headers = fetchedToken ? req.headers.set('X-CSRF-Token', fetchedToken) : req.headers;
      return next(req.clone({ withCredentials: true, headers }));
    }),
  );
};
