import type { NextFunction, Request, Response } from 'express';
import { ForbiddenError, UnauthorizedError } from '../errors/app-error.js';

export function requirePermission(permissionKey: string) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.auth) {
      next(new UnauthorizedError('Authentication required'));
      return;
    }

    if (!req.tenant) {
      next(new ForbiddenError('Tenant context required', 'TENANT_CONTEXT_REQUIRED'));
      return;
    }

    if (!req.tenant.permissions.has(permissionKey)) {
      next(new ForbiddenError(`Missing required permission: ${permissionKey}`, 'FORBIDDEN'));
      return;
    }

    next();
  };
}

export function requireAnyPermission(...permissionKeys: string[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.auth) {
      next(new UnauthorizedError('Authentication required'));
      return;
    }

    if (!req.tenant) {
      next(new ForbiddenError('Tenant context required', 'TENANT_CONTEXT_REQUIRED'));
      return;
    }

    const allowed = permissionKeys.some((key) => req.tenant!.permissions.has(key));
    if (!allowed) {
      next(
        new ForbiddenError(
          `Missing required permission: ${permissionKeys.join(' or ')}`,
          'FORBIDDEN',
        ),
      );
      return;
    }

    next();
  };
}

export function requirePlatformAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!req.auth) {
    next(new UnauthorizedError('Authentication required'));
    return;
  }

  if (!req.auth.isPlatformAdmin) {
    next(new ForbiddenError('Platform administrator access required', 'FORBIDDEN'));
    return;
  }

  next();
}
