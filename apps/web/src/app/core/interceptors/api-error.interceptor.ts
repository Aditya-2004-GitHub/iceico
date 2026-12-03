import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { Router } from '@angular/router';
import { catchError, switchMap, throwError } from 'rxjs';
import { AuthService } from '../services/auth.service';

export const apiErrorInterceptor: HttpInterceptorFn = (req, next) => {
  const authService = inject(AuthService);
  const router = inject(Router);

  return next(req).pipe(
    catchError((error: HttpErrorResponse) => {
      const isAuthEndpoint = req.url.includes('/auth/');
      if (error.status === 401 && !isAuthEndpoint) {
        return authService.refreshSession().pipe(
          switchMap((refreshed) => {
            if (refreshed) {
              return next(req);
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
