import rateLimit from 'express-rate-limit';
import { buildErrorResponse } from '../utils/api-response.js';

export function createApiRateLimiter(windowMs: number, max: number) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, res) => {
      const requestId = typeof res.locals.requestId === 'string' ? res.locals.requestId : 'unknown';
      res
        .status(429)
        .json(
          buildErrorResponse(
            'RATE_LIMITED',
            'Too many requests, please try again later',
            requestId,
          ),
        );
    },
  });
}
