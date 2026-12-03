import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { map, of } from 'rxjs';
import { AuthService } from '../services/auth.service';

export const authGuard: CanActivateFn = (_route, state) => {
  const authService = inject(AuthService);
  const router = inject(Router);

  const toLogin = () =>
    router.createUrlTree(['/login'], {
      queryParams: state.url && state.url !== '/' ? { redirect: state.url } : undefined,
    });

  if (authService.loaded()) {
    return of(authService.user() ? true : toLogin());
  }

  return authService.loadCurrentUser().pipe(map((user) => (user ? true : toLogin())));
};
