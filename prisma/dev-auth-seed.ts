import 'dotenv/config';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import argon2 from 'argon2';
import { createDatabaseService, runSeed, UserStatus } from '@whatsapp-saas/database';

const ALLOWED_LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'postgres']);

export type DevAuthSeedValidationResult =
  | {
      ok: true;
      databaseUrl: string;
      devPassword: string;
      hostname: string;
      warning?: string;
    }
  | {
      ok: false;
      error: string;
    };

export function validateDevAuthSeedEnv(env: NodeJS.ProcessEnv): DevAuthSeedValidationResult {
  if (env['NODE_ENV'] !== 'development') {
    return {
      ok: false,
      error: 'Refusing to run dev auth seed outside NODE_ENV=development.',
    };
  }

  const databaseUrl = env['DATABASE_URL']?.trim();
  if (!databaseUrl) {
    return { ok: false, error: 'DATABASE_URL is required.' };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(databaseUrl);
  } catch {
    return { ok: false, error: 'Refusing to run dev auth seed: DATABASE_URL is malformed.' };
  }

  const hostname = parsedUrl.hostname.trim().toLowerCase();
  if (!hostname) {
    return { ok: false, error: 'Refusing to run dev auth seed: DATABASE_URL has no hostname.' };
  }

  const isLocalHost = ALLOWED_LOCAL_DB_HOSTS.has(hostname);
  const allowRemoteOverride = env['ALLOW_REMOTE_DEV_SEED'] === 'true';

  if (!isLocalHost && !allowRemoteOverride) {
    return {
      ok: false,
      error: `Refusing to run dev auth seed against non-local database host "${hostname}". Set ALLOW_REMOTE_DEV_SEED=true to override explicitly.`,
    };
  }

  const devPassword = env['DEV_USER_PASSWORD']?.trim();
  if (!devPassword || devPassword.length < 8) {
    return {
      ok: false,
      error:
        'DEV_USER_PASSWORD (min 8 chars) is required. Example: $env:DEV_USER_PASSWORD="..."; npm run db:seed:dev-auth',
    };
  }

  return {
    ok: true,
    databaseUrl,
    devPassword,
    hostname,
    ...(!isLocalHost && allowRemoteOverride
      ? {
          warning: `WARNING: ALLOW_REMOTE_DEV_SEED=true is set; running dev auth seed against non-local database host "${hostname}".`,
        }
      : {}),
  };
}

async function main(): Promise<void> {
  const validation = validateDevAuthSeedEnv(process.env);
  if (!validation.ok) {
    console.error(validation.error);
    process.exit(1);
  }
  if (validation.warning) {
    console.warn(validation.warning);
  }

  const db = createDatabaseService({ databaseUrl: validation.databaseUrl });
  await db.connect();

  try {
    await runSeed(db.client);

    const passwordHash = await argon2.hash(validation.devPassword, {
      type: argon2.argon2id,
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });

    const devEmails = [
      'owner@acme-dev.local',
      'owner@globex-dev.local',
      'platform-admin@dev.local',
    ];

    for (const email of devEmails) {
      await db.client.user.update({
        where: { email },
        data: {
          passwordHash,
          status: UserStatus.ACTIVE,
          emailVerifiedAt: new Date(),
        },
      });
    }

    console.log(`Development login credentials provisioned for: ${devEmails.join(', ')}`);
  } finally {
    await db.disconnect();
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((err) => {
    console.error('Dev auth seed failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
