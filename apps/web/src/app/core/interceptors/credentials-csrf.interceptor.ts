import { HttpInterceptorFn } from '@angular/common/http';
import { environment } from '../../../environments/environment';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function readCookie(name: string): string | null {
  if (typeof document === 'undefined' || !document.cookie) {
    return null;
  }
  const prefix = `${name}=`;
  const parts = document.cookie.split(';');
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      return decodeURIComponent(trimmed.slice(prefix.length));
    }
  }
  return null;
}

export const credentialsCsrfInterceptor: HttpInterceptorFn = (req, next) => {
  const isApiRequest = req.url.startsWith(environment.apiBaseUrl) || req.url.startsWith('/api/');
  if (!isApiRequest) {
    return next(req);
  }

  let headers = req.headers;
  if (MUTATING_METHODS.has(req.method.toUpperCase()) && !headers.has('X-CSRF-Token')) {
    const csrfToken = readCookie('wa_csrf');
    if (csrfToken) {
      headers = headers.set('X-CSRF-Token', csrfToken);
    }
  }

  return next(req.clone({ withCredentials: true, headers }));
};
