import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ForbiddenError } from '../../common/errors/app-error.js';

export interface OAuthStatePayload {
  tenantId: string;
  userId: string;
  nonce: string;
  iat: number;
  exp: number;
}

export function signOAuthState(params: {
  tenantId: string;
  userId: string;
  secret: string;
  ttlSeconds?: number;
}): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload: OAuthStatePayload = {
    tenantId: params.tenantId,
    userId: params.userId,
    nonce: randomBytes(16).toString('base64url'),
    iat: nowSec,
    exp: nowSec + (params.ttlSeconds ?? 600),
  };

  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', params.secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyOAuthState(
  stateToken: string,
  params: {
    expectedTenantId: string;
    expectedUserId: string;
    secret: string;
  },
): OAuthStatePayload {
  const dotIdx = stateToken.indexOf('.');
  if (dotIdx <= 0 || dotIdx === stateToken.length - 1) {
    throw new ForbiddenError('Invalid OAuth state format', 'META_OAUTH_STATE_INVALID');
  }

  const encoded = stateToken.slice(0, dotIdx);
  const providedSig = stateToken.slice(dotIdx + 1);
  const expectedSig = createHmac('sha256', params.secret).update(encoded).digest('base64url');

  const bufProvided = Buffer.from(providedSig, 'utf8');
  const bufExpected = Buffer.from(expectedSig, 'utf8');
  if (bufProvided.length !== bufExpected.length || !timingSafeEqual(bufProvided, bufExpected)) {
    throw new ForbiddenError('Invalid OAuth state signature', 'META_OAUTH_STATE_INVALID');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw new ForbiddenError('Malformed OAuth state payload', 'META_OAUTH_STATE_INVALID');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new ForbiddenError('Malformed OAuth state payload', 'META_OAUTH_STATE_INVALID');
  }

  const record = parsed as Partial<OAuthStatePayload>;
  const nowSec = Math.floor(Date.now() / 1000);

  if (
    typeof record.tenantId !== 'string' ||
    typeof record.userId !== 'string' ||
    typeof record.nonce !== 'string' ||
    typeof record.exp !== 'number' ||
    record.exp < nowSec
  ) {
    throw new ForbiddenError('OAuth state expired or invalid', 'META_OAUTH_STATE_EXPIRED');
  }

  if (record.tenantId !== params.expectedTenantId || record.userId !== params.expectedUserId) {
    throw new ForbiddenError(
      'OAuth state does not match authenticated tenant or user',
      'META_OAUTH_STATE_MISMATCH',
    );
  }

  return record as OAuthStatePayload;
}
