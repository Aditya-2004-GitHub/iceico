import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { map, of } from 'rxjs';
import { AuthService } from '../services/auth.service';

export const platformAdminGuard: CanActivateFn = (_route, state) => {
  const authService = inject(AuthService);
  const router = inject(Router);

  const checkAccess = (user: ReturnType<AuthService['user']>) => {
    if (!user) {
      return router.createUrlTree(['/login'], {
        queryParams: { redirect: state.url },
      });
    }
    if (!user.isPlatformAdmin) {
      return router.createUrlTree(['/error'], {
        queryParams: { reason: 'forbidden' },
      });
    }
    return true;
  };

  if (authService.loaded()) {
    return of(checkAccess(authService.user()));
  }

  return authService.loadCurrentUser().pipe(map((user) => checkAccess(user)));
};
