import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { APP_CONSTANTS } from '@whatsapp-saas/shared-config';
import { sanitizeHeaderValue } from '@whatsapp-saas/shared-utils';

export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = sanitizeHeaderValue(req.header(APP_CONSTANTS.REQUEST_ID_HEADER));
  const requestId = incoming ?? `req_${randomUUID()}`;

  res.locals.requestId = requestId;
  res.setHeader(APP_CONSTANTS.REQUEST_ID_HEADER, requestId);
  next();
}
