import 'dotenv/config';
import { Pool } from 'pg';

function validatePassword(password, label) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error(`${label} password must not be empty`);
  }
  if (password.includes('\0')) {
    throw new Error(`${label} password must not contain NUL characters`);
  }
}

function resolveValidatedPassword(role, envPassKey, envUrlKey, required) {
  const hasExplicitPass = Object.prototype.hasOwnProperty.call(process.env, envPassKey);
  const explicitPass = process.env[envPassKey];
  const urlStr = process.env[envUrlKey];

  let urlPass;
  if (urlStr !== undefined && urlStr.length > 0) {
    const parsed = new URL(urlStr);
    if (parsed.password) {
      urlPass = decodeURIComponent(parsed.password);
    }
  }

  if (hasExplicitPass) {
    validatePassword(explicitPass, envPassKey);
  }
  if (urlPass !== undefined) {
    validatePassword(urlPass, envUrlKey);
  }

  if (hasExplicitPass && urlPass !== undefined && explicitPass !== urlPass) {
    throw new Error(
      `Password mismatch for ${role}: ${envPassKey} does not match password in ${envUrlKey}`,
    );
  }

  const resolved = explicitPass ?? urlPass;
  if (!resolved) {
    if (required) {
      throw new Error(`${envPassKey} or ${envUrlKey} (with non-empty password) must be set`);
    }
    return undefined;
  }

  validatePassword(resolved, role);
  return resolved;
}

async function provisionRole(pool, roleName, password) {
  const escaped = password.replace(/'/g, "''");
  await pool.query(
    `ALTER ROLE "${roleName}" WITH LOGIN PASSWORD '${escaped}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`,
  );
  console.log(`Provisioned restricted PostgreSQL role ${roleName} successfully.`);
}

async function main() {
  const adminUrl = process.env['DATABASE_URL'];
  if (!adminUrl) {
    throw new Error('DATABASE_URL is required to provision PostgreSQL roles');
  }

  const roleSpecs = [
    {
      role: 'app_user',
      passKey: 'APP_DATABASE_PASSWORD',
      urlKey: 'APP_DATABASE_URL',
      required: true,
    },
    {
      role: 'auth_system_user',
      passKey: 'AUTH_DATABASE_PASSWORD',
      urlKey: 'AUTH_DATABASE_URL',
      required: false,
    },
    {
      role: 'webhook_ingest_user',
      passKey: 'INGEST_DATABASE_PASSWORD',
      urlKey: 'INGEST_DATABASE_URL',
      required: false,
    },
    {
      role: 'platform_admin_user',
      passKey: 'PLATFORM_ADMIN_DATABASE_PASSWORD',
      urlKey: 'PLATFORM_ADMIN_DATABASE_URL',
      required: false,
    },
  ];

  const pool = new Pool({ connectionString: adminUrl, max: 1 });
  try {
    for (const spec of roleSpecs) {
      const password = resolveValidatedPassword(
        spec.role,
        spec.passKey,
        spec.urlKey,
        spec.required,
      );
      if (!password) {
        continue;
      }
      await provisionRole(pool, spec.role, password);
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error(
    'Failed to provision PostgreSQL roles:',
    err instanceof Error ? err.message : 'Unknown error',
  );
  process.exit(1);
});
