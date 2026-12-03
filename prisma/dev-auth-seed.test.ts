import { describe, expect, it } from 'vitest';
import { validateDevAuthSeedEnv } from './dev-auth-seed.js';

describe('dev-auth-seed database host safety guard', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'development',
    DEV_USER_PASSWORD: 'DevLogin!2026',
  };

  it('allows localhost, 127.0.0.1, ::1 (bracketed), and postgres hostnames', () => {
    for (const host of ['localhost', '127.0.0.1', '[::1]', 'postgres']) {
      const result = validateDevAuthSeedEnv({
        ...baseEnv,
        DATABASE_URL: `postgresql://user:secretpass@${host}:5432/whatsapp_saas`,
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.warning).toBeUndefined();
      }
    }
  });

  it('rejects non-local database hosts without ALLOW_REMOTE_DEV_SEED=true and never leaks credentials', () => {
    const result = validateDevAuthSeedEnv({
      ...baseEnv,
      DATABASE_URL: 'postgresql://produser:supersecret@db.prod.example.com:5432/whatsapp_saas',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('db.prod.example.com');
      expect(result.error).not.toContain('produser');
      expect(result.error).not.toContain('supersecret');
      expect(result.error).not.toContain('postgresql://');
    }
  });

  it('rejects malformed database URLs safely without leaking input', () => {
    const result = validateDevAuthSeedEnv({
      ...baseEnv,
      DATABASE_URL: 'not-a-valid-url://produser:supersecret',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('malformed');
      expect(result.error).not.toContain('supersecret');
    }
  });

  it('allows remote host only when ALLOW_REMOTE_DEV_SEED=true with a clear warning, and never bypasses NODE_ENV', () => {
    const allowed = validateDevAuthSeedEnv({
      ...baseEnv,
      DATABASE_URL: 'postgresql://user:supersecret@staging.db.internal:5432/whatsapp_saas',
      ALLOW_REMOTE_DEV_SEED: 'true',
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.warning).toContain('ALLOW_REMOTE_DEV_SEED=true');
      expect(allowed.warning).toContain('staging.db.internal');
      expect(allowed.warning).not.toContain('supersecret');
      expect(allowed.warning).not.toContain('postgresql://');
    }

    const blockedInProd = validateDevAuthSeedEnv({
      NODE_ENV: 'production',
      DEV_USER_PASSWORD: 'DevLogin!2026',
      DATABASE_URL: 'postgresql://user:supersecret@localhost:5432/whatsapp_saas',
      ALLOW_REMOTE_DEV_SEED: 'true',
    });
    expect(blockedInProd.ok).toBe(false);
    if (!blockedInProd.ok) {
      expect(blockedInProd.error).toContain('NODE_ENV=development');
    }
  });
});
