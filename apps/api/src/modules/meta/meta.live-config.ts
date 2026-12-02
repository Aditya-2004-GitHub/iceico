import { resolve } from 'node:path';
import dotenv from 'dotenv';

export function resolveRootEnvPath(): string {
  return resolve(import.meta.dirname, '../../../../../.env');
}

export function loadRootEnvIfNeeded(): string {
  const envPath = resolveRootEnvPath();
  dotenv.config({ path: envPath });
  return envPath;
}

export function shouldRunRealMetaTests(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env['META_RUN_REAL_TESTS'] === 'true';
}

export function getRequiredRealMetaConfig(env: Record<string, string | undefined> = process.env): {
  accessToken: string;
  wabaId: string;
  phoneNumberId?: string;
  graphApiVersion: string;
  appId?: string;
  appSecret?: string;
} {
  const accessToken = env['META_TEST_ACCESS_TOKEN']?.trim();
  const wabaId = env['META_TEST_WABA_ID']?.trim();
  const phoneNumberId = env['META_TEST_PHONE_NUMBER_ID']?.trim();

  const missing: string[] = [];
  if (!accessToken) missing.push('META_TEST_ACCESS_TOKEN');
  if (!wabaId) missing.push('META_TEST_WABA_ID');

  if (missing.length > 0) {
    throw new Error(
      `Missing required real Meta test environment variable(s): ${missing.join(', ')}`,
    );
  }

  return {
    accessToken: accessToken!,
    wabaId: wabaId!,
    phoneNumberId: phoneNumberId || undefined,
    graphApiVersion: env['META_GRAPH_API_VERSION']?.trim() || 'v26.0',
    appId: env['META_APP_ID']?.trim() || undefined,
    appSecret: env['META_APP_SECRET']?.trim() || undefined,
  };
}

export function maskIdentifier(value: string, visibleTail = 4): string {
  const trimmed = value.trim();
  if (trimmed.length <= visibleTail) {
    return '*'.repeat(trimmed.length);
  }
  return `${'*'.repeat(trimmed.length - visibleTail)}${trimmed.slice(-visibleTail)}`;
}

export function getSendTestTemplateConfig(
  env: Record<string, string | undefined> = process.env,
  overrides?: { templateName?: string; languageCode?: string },
): {
  accessToken: string;
  phoneNumberId: string;
  recipientPhone: string;
  templateName: string;
  languageCode: string;
  graphApiVersion: string;
} {
  const accessToken = env['META_TEST_ACCESS_TOKEN']?.trim();
  const phoneNumberId = env['META_TEST_PHONE_NUMBER_ID']?.trim();
  const recipientPhone = env['META_TEST_RECIPIENT_PHONE']?.trim();
  const templateName = (overrides?.templateName ?? env['META_TEST_TEMPLATE_NAME'])?.trim();
  const languageCode = (overrides?.languageCode ?? env['META_TEST_TEMPLATE_LANGUAGE'])?.trim();

  const missing: string[] = [];
  if (!accessToken) missing.push('META_TEST_ACCESS_TOKEN');
  if (!phoneNumberId) missing.push('META_TEST_PHONE_NUMBER_ID');
  if (!recipientPhone) missing.push('META_TEST_RECIPIENT_PHONE');
  if (!templateName) missing.push('META_TEST_TEMPLATE_NAME (or --template)');
  if (!languageCode) missing.push('META_TEST_TEMPLATE_LANGUAGE (or --language)');

  if (missing.length > 0) {
    throw new Error(`Missing required test-message configuration: ${missing.join(', ')}`);
  }

  if (!/^\d{6,32}$/.test(phoneNumberId!)) {
    throw new Error('META_TEST_PHONE_NUMBER_ID must be 6-32 digits');
  }

  if (!/^\d{8,15}$/.test(recipientPhone!)) {
    throw new Error('META_TEST_RECIPIENT_PHONE must be 8-15 E.164 digits without + or spaces');
  }

  const graphApiVersion = env['META_GRAPH_API_VERSION']?.trim() || 'v26.0';
  if (!/^v\d+\.\d+$/.test(graphApiVersion)) {
    throw new Error('META_GRAPH_API_VERSION must match v<major>.<minor> (e.g. v26.0)');
  }

  return {
    accessToken: accessToken!,
    phoneNumberId: phoneNumberId!,
    recipientPhone: recipientPhone!,
    templateName: templateName!,
    languageCode: languageCode!,
    graphApiVersion,
  };
}
