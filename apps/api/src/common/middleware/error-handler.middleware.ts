import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../errors/app-error.js';
import type { AppLogger } from '../logger/logger.js';
import { buildErrorResponse } from '../utils/api-response.js';

export function createErrorHandlerMiddleware(logger: AppLogger, nodeEnv: string) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const requestId = typeof res.locals.requestId === 'string' ? res.locals.requestId : 'unknown';

    if (err instanceof AppError) {
      logger.warn({ requestId, path: req.originalUrl, code: err.code }, err.message);
      res
        .status(err.statusCode)
        .json(buildErrorResponse(err.code, err.message, requestId, err.details));
      return;
    }

    const message =
      nodeEnv === 'production'
        ? 'An unexpected internal error occurred'
        : err instanceof Error
          ? err.message
          : 'An unexpected internal error occurred';

    const safeError =
      err instanceof Error
        ? {
            name: err.name,
            message: err.message,
            stack: nodeEnv === 'production' ? undefined : err.stack,
          }
        : { message: 'Unknown error' };

    logger.error({ requestId, path: req.originalUrl, err: safeError }, 'Unhandled API error');
    res.status(500).json(buildErrorResponse('INTERNAL_ERROR', message, requestId));
  };
}
