import { describe, expect, it, vi } from 'vitest';
import { PhoneNumberStatus, WabaStatus } from '@whatsapp-saas/database';
import { decryptMetaCredential } from '../apps/api/src/modules/meta/meta.credentials.js';
import {
  provisionAcmeTestWaba,
  validateDevMetaSeedEnv,
  verifyTestMetaAssets,
  type MetaGraphVerifier,
} from './dev-meta-seed.js';

describe('dev-meta-seed validation and provisioning', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'development',
    DATABASE_URL: 'postgresql://postgres:secret@localhost:5433/whatsapp_saas',
    APP_DATABASE_URL: 'postgresql://app_user:secret@127.0.0.1:5433/whatsapp_saas',
    META_TEST_ACCESS_TOKEN: 'EAATestTokenSecretValue',
    META_TEST_WABA_ID: '123456789012345',
    META_TEST_PHONE_NUMBER_ID: '987654321098765',
    META_GRAPH_API_VERSION: 'v27.0',
    ACCESS_TOKEN_SECRET: 'a-very-long-test-secret-with-at-least-32-chars',
  };

  it('refuses execution outside NODE_ENV=development even with ALLOW_REMOTE_DEV_SEED=true', () => {
    const result = validateDevMetaSeedEnv({
      ...baseEnv,
      NODE_ENV: 'production',
      ALLOW_REMOTE_DEV_SEED: 'true',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('NODE_ENV=development');
    }
  });

  it('enforces local database host allowlist and supports explicit remote override with warning', () => {
    for (const host of ['localhost', '127.0.0.1', '[::1]', 'postgres']) {
      const ok = validateDevMetaSeedEnv({
        ...baseEnv,
        DATABASE_URL: `postgresql://u:secret@${host}:5433/db`,
        APP_DATABASE_URL: `postgresql://u:secret@${host}:5433/db`,
      });
      expect(ok.ok).toBe(true);
    }

    const rejected = validateDevMetaSeedEnv({
      ...baseEnv,
      APP_DATABASE_URL: 'postgresql://u:supersecret@prod.db.example.com:5433/db',
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error).toContain('prod.db.example.com');
      expect(rejected.error).not.toContain('supersecret');
    }

    const overridden = validateDevMetaSeedEnv({
      ...baseEnv,
      APP_DATABASE_URL: 'postgresql://u:supersecret@staging.db.internal:5433/db',
      ALLOW_REMOTE_DEV_SEED: 'true',
    });
    expect(overridden.ok).toBe(true);
    if (overridden.ok) {
      expect(overridden.config.warnings).toHaveLength(1);
      expect(overridden.config.warnings[0]).toContain('ALLOW_REMOTE_DEV_SEED=true');
      expect(overridden.config.warnings[0]).not.toContain('supersecret');
    }
  });

  it('requires META_TEST_ACCESS_TOKEN, META_TEST_WABA_ID, and META_TEST_PHONE_NUMBER_ID', () => {
    const missing = validateDevMetaSeedEnv({
      ...baseEnv,
      META_TEST_ACCESS_TOKEN: '',
    });
    expect(missing.ok).toBe(false);
  });

  it('rejects invalid or expired Meta test tokens before any DB write', async () => {
    const client: MetaGraphVerifier = {
      validateAccessToken: vi.fn().mockResolvedValue({
        valid: false,
        scopes: [],
        errorMessage: 'Session has expired',
      }),
      getWabaInfo: vi.fn(),
      listPhoneNumbers: vi.fn(),
      getPhoneNumberInfo: vi.fn(),
    };

    const validated = validateDevMetaSeedEnv(baseEnv);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const connectTenantAssets = vi.fn();
    await expect(
      provisionAcmeTestWaba({
        config: validated.config,
        client,
        lookupAcmeOwner: vi.fn(),
        repository: { connectTenantAssets },
      }),
    ).rejects.toThrow(/invalid or expired/i);

    expect(connectTenantAssets).not.toHaveBeenCalled();
    expect(client.getWabaInfo).not.toHaveBeenCalled();
  });

  it('rejects when test phone number does not belong to configured WABA', async () => {
    const client: MetaGraphVerifier = {
      validateAccessToken: vi.fn().mockResolvedValue({
        valid: true,
        appId: 'app-1',
        type: 'USER',
        scopes: ['whatsapp_business_messaging'],
      }),
      getWabaInfo: vi.fn().mockResolvedValue({
        id: '123456789012345',
        name: 'Test WABA',
      }),
      listPhoneNumbers: vi.fn().mockResolvedValue([
        {
          id: '111111111111111',
          displayPhoneNumber: '+1 555 000 0000',
          status: 'CONNECTED',
        },
      ]),
      getPhoneNumberInfo: vi.fn().mockResolvedValue({
        id: '987654321098765',
        displayPhoneNumber: '+1 555 111 2222',
        status: 'CONNECTED',
      }),
    };

    const validated = validateDevMetaSeedEnv(baseEnv);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    await expect(verifyTestMetaAssets(client, validated.config)).rejects.toThrow(
      /does not belong to WABA/i,
    );
  });

  it('encrypts token with AES-256-GCM and delegates idempotently to MetaRepository.connectTenantAssets', async () => {
    const client: MetaGraphVerifier = {
      validateAccessToken: vi.fn().mockResolvedValue({
        valid: true,
        appId: 'app-1',
        type: 'USER',
        scopes: ['whatsapp_business_messaging'],
      }),
      getWabaInfo: vi.fn().mockResolvedValue({
        id: '123456789012345',
        name: 'Test WABA',
        currency: 'USD',
        timezoneId: '1',
      }),
      listPhoneNumbers: vi.fn().mockResolvedValue([
        {
          id: '987654321098765',
          displayPhoneNumber: '+1 555 111 2222',
          qualityRating: 'GREEN',
          status: 'CONNECTED',
        },
      ]),
      getPhoneNumberInfo: vi.fn().mockResolvedValue({
        id: '987654321098765',
        displayPhoneNumber: '+1 555 111 2222',
        qualityRating: 'GREEN',
        status: 'CONNECTED',
      }),
    };

    const connectTenantAssets = vi.fn().mockImplementation(async (params) => ({
      id: 'waba-uuid',
      tenantId: params.tenantId,
      metaWabaId: params.metaWabaId,
      displayName: params.displayName,
      status: WabaStatus.CONNECTED,
      tokenStatus: 'ACTIVE_ENCRYPTED',
      hasCredentialRef: true,
      metadata: params.metadataJson,
      phoneNumbers: params.phoneNumbers.map(
        (pn: { metaPhoneNumberId: string; displayPhoneNumber: string }) => ({
          id: 'phone-uuid',
          metaPhoneNumberId: pn.metaPhoneNumberId,
          displayPhoneNumber: pn.displayPhoneNumber,
          qualityRating: 'GREEN',
          status: PhoneNumberStatus.CONNECTED,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      ),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));

    const validated = validateDevMetaSeedEnv(baseEnv);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    await provisionAcmeTestWaba({
      config: validated.config,
      client,
      lookupAcmeOwner: async () => ({ tenantId: 'acme-tenant-id', userId: 'acme-owner-id' }),
      repository: { connectTenantAssets },
    });
    await provisionAcmeTestWaba({
      config: validated.config,
      client,
      lookupAcmeOwner: async () => ({ tenantId: 'acme-tenant-id', userId: 'acme-owner-id' }),
      repository: { connectTenantAssets },
    });

    expect(connectTenantAssets).toHaveBeenCalledTimes(2);
    const callArg = connectTenantAssets.mock.calls[0]![0];
    expect(callArg.tenantId).toBe('acme-tenant-id');
    expect(callArg.userId).toBe('acme-owner-id');
    expect(callArg.credentialRef).toMatch(/^enc:v1:/);
    expect(callArg.credentialRef).not.toContain(baseEnv['META_TEST_ACCESS_TOKEN']);
    expect(decryptMetaCredential(callArg.credentialRef, validated.config.encryptionSecret)).toBe(
      baseEnv['META_TEST_ACCESS_TOKEN'],
    );
  });
});
