import { inject } from '@angular/core';
import { type CanActivateFn, Router } from '@angular/router';
import { map, of } from 'rxjs';
import { AuthService } from '../services/auth.service';

export function permissionGuard(...requiredAnyPermissions: string[]): CanActivateFn {
  return (_route, state) => {
    const authService = inject(AuthService);
    const router = inject(Router);

    const check = () => {
      if (authService.hasAnyPermission(...requiredAnyPermissions)) {
        return true;
      }
      const target = authService.defaultRoute();
      if (state.url === target || state.url.startsWith(`${target}?`)) {
        return router.createUrlTree(['/error']);
      }
      return router.createUrlTree([target]);
    };

    if (authService.loaded() && authService.user()) {
      return of(check());
    }

    return authService.loadCurrentUser().pipe(
      map((user) => {
        if (!user) {
          return router.createUrlTree(['/login']);
        }
        return check();
      }),
    );
  };
}
