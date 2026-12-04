import 'dotenv/config';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDatabaseService,
  MembershipStatus,
  PhoneNumberStatus,
  TenantStatus,
  UserStatus,
} from '@whatsapp-saas/database';
import {
  MetaGraphClient,
  type MetaPhoneNumberInfo,
  type MetaWabaInfo,
} from '../apps/api/src/modules/meta/meta.client.js';
import { encryptMetaCredential } from '../apps/api/src/modules/meta/meta.credentials.js';
import {
  MetaRepository,
  type ConnectedWabaDto,
} from '../apps/api/src/modules/meta/meta.repository.js';

const ALLOWED_LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'postgres']);
const ACME_TENANT_SLUG = 'acme-corp';
const ACME_OWNER_EMAIL = 'owner@acme-dev.local';

export interface DevMetaSeedConfig {
  databaseUrl: string;
  appDatabaseUrl: string;
  accessToken: string;
  wabaId: string;
  phoneNumberId: string;
  graphApiVersion: string;
  metaAppId?: string;
  metaAppSecret?: string;
  encryptionSecret: string;
  warnings: string[];
}

export type DevMetaSeedValidationResult =
  { ok: true; config: DevMetaSeedConfig } | { ok: false; error: string };

function validateDatabaseHost(
  rawUrl: string | undefined,
  varName: string,
  allowRemoteOverride: boolean,
): { ok: true; url: string; warning?: string } | { ok: false; error: string } {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return { ok: false, error: `${varName} is required.` };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Refusing to run dev meta seed: ${varName} is malformed.` };
  }

  const hostname = parsed.hostname.trim().toLowerCase();
  if (!hostname) {
    return { ok: false, error: `Refusing to run dev meta seed: ${varName} has no hostname.` };
  }

  if (ALLOWED_LOCAL_DB_HOSTS.has(hostname)) {
    return { ok: true, url: trimmed };
  }

  if (!allowRemoteOverride) {
    return {
      ok: false,
      error: `Refusing to run dev meta seed against non-local ${varName} host "${hostname}". Set ALLOW_REMOTE_DEV_SEED=true to override explicitly.`,
    };
  }

  return {
    ok: true,
    url: trimmed,
    warning: `WARNING: ALLOW_REMOTE_DEV_SEED=true is set; running dev meta seed against non-local ${varName} host "${hostname}".`,
  };
}

export function validateDevMetaSeedEnv(env: NodeJS.ProcessEnv): DevMetaSeedValidationResult {
  if (env['NODE_ENV'] !== 'development') {
    return {
      ok: false,
      error: 'Refusing to run dev meta seed outside NODE_ENV=development.',
    };
  }

  const allowRemoteOverride = env['ALLOW_REMOTE_DEV_SEED'] === 'true';
  const dbCheck = validateDatabaseHost(env['DATABASE_URL'], 'DATABASE_URL', allowRemoteOverride);
  if (!dbCheck.ok) {
    return dbCheck;
  }

  const appDbCheck = validateDatabaseHost(
    env['APP_DATABASE_URL'],
    'APP_DATABASE_URL',
    allowRemoteOverride,
  );
  if (!appDbCheck.ok) {
    return appDbCheck;
  }

  const accessToken = env['META_TEST_ACCESS_TOKEN']?.trim();
  const wabaId = env['META_TEST_WABA_ID']?.trim();
  const phoneNumberId = env['META_TEST_PHONE_NUMBER_ID']?.trim();
  if (!accessToken || !wabaId || !phoneNumberId) {
    return {
      ok: false,
      error:
        'META_TEST_ACCESS_TOKEN, META_TEST_WABA_ID, and META_TEST_PHONE_NUMBER_ID are required.',
    };
  }

  const encryptionSecret =
    env['META_TOKEN_ENCRYPTION_KEY']?.trim() || env['ACCESS_TOKEN_SECRET']?.trim();
  if (!encryptionSecret || encryptionSecret.length < 32) {
    return {
      ok: false,
      error: 'META_TOKEN_ENCRYPTION_KEY or ACCESS_TOKEN_SECRET (min 32 chars) is required.',
    };
  }

  const warnings: string[] = [];
  if (dbCheck.warning) warnings.push(dbCheck.warning);
  if (appDbCheck.warning) warnings.push(appDbCheck.warning);

  return {
    ok: true,
    config: {
      databaseUrl: dbCheck.url,
      appDatabaseUrl: appDbCheck.url,
      accessToken,
      wabaId,
      phoneNumberId,
      graphApiVersion: env['META_GRAPH_API_VERSION']?.trim() || 'v27.0',
      metaAppId: env['META_APP_ID']?.trim() || undefined,
      metaAppSecret: env['META_APP_SECRET']?.trim() || undefined,
      encryptionSecret,
      warnings,
    },
  };
}

function mapPhoneStatus(status?: string): PhoneNumberStatus {
  if (!status) return PhoneNumberStatus.CONNECTED;
  const upper = status.toUpperCase();
  if (upper === 'CONNECTED' || upper === 'ACTIVE' || upper === 'VERIFIED') {
    return PhoneNumberStatus.CONNECTED;
  }
  if (upper === 'FLAGGED' || upper === 'RESTRICTED') {
    return PhoneNumberStatus.FLAGGED;
  }
  if (upper === 'DISCONNECTED') {
    return PhoneNumberStatus.DISCONNECTED;
  }
  return PhoneNumberStatus.PENDING;
}

export interface MetaGraphVerifier {
  validateAccessToken: MetaGraphClient['validateAccessToken'];
  getWabaInfo: MetaGraphClient['getWabaInfo'];
  listPhoneNumbers: MetaGraphClient['listPhoneNumbers'];
  getPhoneNumberInfo: MetaGraphClient['getPhoneNumberInfo'];
}

export async function verifyTestMetaAssets(
  client: MetaGraphVerifier,
  config: Pick<
    DevMetaSeedConfig,
    | 'accessToken'
    | 'wabaId'
    | 'phoneNumberId'
    | 'metaAppId'
    | 'graphApiVersion'
    | 'encryptionSecret'
  >,
): Promise<{
  wabaInfo: MetaWabaInfo;
  phoneInfo: MetaPhoneNumberInfo;
  credentialRef: string;
  metadataJson: Record<string, unknown>;
  phoneStatus: PhoneNumberStatus;
}> {
  const tokenValidation = await client.validateAccessToken(config.accessToken);
  if (!tokenValidation.valid) {
    throw new Error(
      `Meta test access token is invalid or expired: ${tokenValidation.errorMessage ?? 'validation failed'}`,
    );
  }

  if (config.metaAppId && tokenValidation.appId && tokenValidation.appId !== config.metaAppId) {
    throw new Error(
      `Meta test access token appId (${tokenValidation.appId}) does not match configured META_APP_ID.`,
    );
  }

  const wabaInfo = await client.getWabaInfo(config.wabaId, config.accessToken);
  const wabaPhones = await client.listPhoneNumbers(wabaInfo.id, config.accessToken);
  const phoneInfo = await client.getPhoneNumberInfo(config.phoneNumberId, config.accessToken);

  if (!wabaPhones.some((pn) => pn.id === phoneInfo.id)) {
    throw new Error(
      `Phone number ${phoneInfo.id} does not belong to WABA ${wabaInfo.id}. Refusing to provision mismatched assets.`,
    );
  }

  return {
    wabaInfo,
    phoneInfo,
    credentialRef: encryptMetaCredential(config.accessToken, config.encryptionSecret),
    metadataJson: {
      mode: 'development',
      source: 'dev_test_waba_cli',
      graphApiVersion: config.graphApiVersion,
      currency: wabaInfo.currency ?? null,
      timezoneId: wabaInfo.timezoneId ?? null,
      tokenType: tokenValidation.type ?? 'USER',
      tokenExpiresAt: tokenValidation.expiresAt ?? null,
      tokenStatus: 'ACTIVE_ENCRYPTED',
    },
    phoneStatus: mapPhoneStatus(phoneInfo.status),
  };
}

export async function provisionAcmeTestWaba(deps: {
  config: DevMetaSeedConfig;
  client: MetaGraphVerifier;
  lookupAcmeOwner: () => Promise<{ tenantId: string; userId: string }>;
  repository: Pick<MetaRepository, 'connectTenantAssets'>;
}): Promise<ConnectedWabaDto> {
  const verified = await verifyTestMetaAssets(deps.client, deps.config);
  const { tenantId, userId } = await deps.lookupAcmeOwner();

  return deps.repository.connectTenantAssets({
    tenantId,
    userId,
    metaWabaId: verified.wabaInfo.id,
    displayName: verified.wabaInfo.name,
    credentialRef: verified.credentialRef,
    metadataJson: verified.metadataJson,
    phoneNumbers: [
      {
        metaPhoneNumberId: verified.phoneInfo.id,
        displayPhoneNumber: verified.phoneInfo.displayPhoneNumber,
        qualityRating: verified.phoneInfo.qualityRating,
        status: verified.phoneStatus,
      },
    ],
  });
}

async function main(): Promise<void> {
  const validation = validateDevMetaSeedEnv(process.env);
  if (!validation.ok) {
    console.error(validation.error);
    process.exit(1);
  }

  for (const warning of validation.config.warnings) {
    console.warn(warning);
  }

  const adminDb = createDatabaseService({ databaseUrl: validation.config.databaseUrl });
  const appDb = createDatabaseService({ databaseUrl: validation.config.appDatabaseUrl });

  await Promise.all([adminDb.connect(), appDb.connect()]);
  await appDb.verifyRole('app_user');

  try {
    const client = new MetaGraphClient({
      graphApiVersion: validation.config.graphApiVersion,
      appId: validation.config.metaAppId,
      appSecret: validation.config.metaAppSecret,
    });

    const connected = await provisionAcmeTestWaba({
      config: validation.config,
      client,
      repository: new MetaRepository(appDb),
      lookupAcmeOwner: async () => {
        const tenant = await adminDb.client.tenant.findFirst({
          where: { slug: ACME_TENANT_SLUG, status: TenantStatus.ACTIVE, deletedAt: null },
          select: { id: true },
        });
        if (!tenant) {
          throw new Error(`Active tenant "${ACME_TENANT_SLUG}" not found.`);
        }

        const owner = await adminDb.client.user.findFirst({
          where: { email: ACME_OWNER_EMAIL, status: UserStatus.ACTIVE, deletedAt: null },
          select: { id: true },
        });
        if (!owner) {
          throw new Error(`Active owner "${ACME_OWNER_EMAIL}" not found.`);
        }

        const membership = await adminDb.client.tenantMembership.findFirst({
          where: {
            tenantId: tenant.id,
            userId: owner.id,
            status: MembershipStatus.ACTIVE,
          },
          select: { id: true },
        });
        if (!membership) {
          throw new Error(
            `Active membership for "${ACME_OWNER_EMAIL}" in "${ACME_TENANT_SLUG}" not found.`,
          );
        }

        return { tenantId: tenant.id, userId: owner.id };
      },
    });

    console.log(
      `Provisioned Meta Test WABA (${connected.metaWabaId}) and ${connected.phoneNumbers.length} phone number(s) for tenant ${ACME_TENANT_SLUG}.`,
    );
  } finally {
    await Promise.all([adminDb.disconnect(), appDb.disconnect()]);
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((err) => {
    console.error(
      'Dev Meta WABA seed failed:',
      err instanceof Error ? err.message : 'UnknownError',
    );
    process.exit(1);
  });
}
