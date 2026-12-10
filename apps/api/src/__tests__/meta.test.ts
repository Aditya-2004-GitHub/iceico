import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHmac } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { parseApiEnv } from '../config/env.js';
import { createLogger } from '../common/logger/logger.js';
import { MetaGraphClient } from '../modules/meta/meta.client.js';
import { MetaService } from '../modules/meta/meta.service.js';
import {
  getRequiredRealMetaConfig,
  getSendTestTemplateConfig,
  maskIdentifier,
  resolveRootEnvPath,
  shouldRunRealMetaTests,
} from '../modules/meta/meta.live-config.js';
import { signOAuthState, verifyOAuthState } from '../modules/meta/meta.state.js';
import {
  summarizeMetaWebhookPayload,
  verifyMetaWebhookChallenge,
  verifyMetaWebhookSignature,
} from '../modules/meta/meta.webhook.js';
import { embeddedSignupCallbackSchema } from '../modules/meta/meta.schema.js';

describe('Meta Integration Unit Tests', () => {
  it('signs and verifies tenant-bound OAuth state and rejects tampering or mismatch', () => {
    const secret = 'test_only_oauth_state_secret_32_characters_min';
    const state = signOAuthState({
      tenantId: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222',
      secret,
      ttlSeconds: 600,
    });

    const verified = verifyOAuthState(state, {
      expectedTenantId: '11111111-1111-4111-8111-111111111111',
      expectedUserId: '22222222-2222-4222-8222-222222222222',
      secret,
    });
    expect(verified.tenantId).toBe('11111111-1111-4111-8111-111111111111');

    // Tampered signature
    expect(() =>
      verifyOAuthState(`${state}x`, {
        expectedTenantId: '11111111-1111-4111-8111-111111111111',
        expectedUserId: '22222222-2222-4222-8222-222222222222',
        secret,
      }),
    ).toThrow('Invalid OAuth state signature');

    // Cross-tenant mismatch
    expect(() =>
      verifyOAuthState(state, {
        expectedTenantId: '33333333-3333-4333-8333-333333333333',
        expectedUserId: '22222222-2222-4222-8222-222222222222',
        secret,
      }),
    ).toThrow('OAuth state does not match authenticated tenant or user');

    // Expired state
    const expired = signOAuthState({
      tenantId: '11111111-1111-4111-8111-111111111111',
      userId: '22222222-2222-4222-8222-222222222222',
      secret,
      ttlSeconds: -10,
    });
    expect(() =>
      verifyOAuthState(expired, {
        expectedTenantId: '11111111-1111-4111-8111-111111111111',
        expectedUserId: '22222222-2222-4222-8222-222222222222',
        secret,
      }),
    ).toThrow('OAuth state expired or invalid');
  });

  it('validates Embedded Signup callback payload schema', () => {
    const parsed = embeddedSignupCallbackSchema.parse({
      state: 'abc12345678901234567890',
      event: 'FINISH',
      code: 'auth-code-12345',
      wabaId: '100200300400',
      phoneNumberId: '500600700800',
    });
    expect(parsed.event).toBe('FINISH');
    expect(() => embeddedSignupCallbackSchema.parse({ state: 'short' })).toThrow();
  });

  it('handles MetaGraphClient token exchange, asset lookup, Meta errors, and timeouts', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'temp_token_123', token_type: 'bearer' }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: { is_valid: true, app_id: '12345', scopes: ['whatsapp_business_management'] },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'waba_1', name: 'Test WABA', currency: 'USD' }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ id: 'pn_1', display_phone_number: '+1 555-0100', quality_rating: 'GREEN' }],
          }),
          { status: 200 },
        ),
      );

    const client = new MetaGraphClient({
      graphApiVersion: 'v26.0',
      appId: '12345',
      appSecret: 'super_secret',
      fetchFn: mockFetch,
    });

    const token = await client.exchangeCodeForToken('code_123', 'http://localhost:4200/meta-setup');
    expect(token.accessToken).toBe('temp_token_123');

    const validation = await client.validateAccessToken('temp_token_123');
    expect(validation.valid).toBe(true);
    expect(validation.scopes).toContain('whatsapp_business_management');

    const waba = await client.getWabaInfo('waba_1', 'temp_token_123');
    expect(waba.name).toBe('Test WABA');

    const phones = await client.listPhoneNumbers('waba_1', 'temp_token_123');
    expect(phones).toHaveLength(1);
    expect(phones[0]?.displayPhoneNumber).toBe('+1 555-0100');

    // Meta API error response
    const errFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: { message: 'Invalid OAuth access token.', code: 190 } }),
        {
          status: 400,
        },
      ),
    );
    const errClient = new MetaGraphClient({ graphApiVersion: 'v26.0', fetchFn: errFetch });
    await expect(errClient.getWabaInfo('waba_1', 'bad_token')).rejects.toThrow(
      'Invalid OAuth access token.',
    );

    // Timeout error
    const timeoutErr = new Error('timed out');
    timeoutErr.name = 'TimeoutError';
    const timeoutFetch = vi.fn<typeof fetch>().mockRejectedValueOnce(timeoutErr);
    const timeoutClient = new MetaGraphClient({ graphApiVersion: 'v26.0', fetchFn: timeoutFetch });
    await expect(timeoutClient.getWabaInfo('waba_1', 'token')).rejects.toThrow(
      'Meta Graph API request timed out',
    );
  });

  it('verifies Meta webhook challenge and HMAC-SHA256 raw-body signatures', () => {
    expect(
      verifyMetaWebhookChallenge(
        {
          'hub.mode': 'subscribe',
          'hub.verify_token': 'my_verify_token',
          'hub.challenge': '12345',
        },
        'my_verify_token',
      ),
    ).toBe('12345');

    expect(() =>
      verifyMetaWebhookChallenge(
        { 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': '12345' },
        'my_verify_token',
      ),
    ).toThrow('Invalid Meta webhook verify token');

    const rawBody = Buffer.from('{"object":"whatsapp_business_account","entry":[]}', 'utf8');
    const secret = 'meta_app_secret_123456';
    const validSig = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;

    expect(() => verifyMetaWebhookSignature(rawBody, validSig, secret)).not.toThrow();
    expect(() => verifyMetaWebhookSignature(rawBody, 'sha256=deadbeef', secret)).toThrow(
      'Invalid Meta webhook signature',
    );
    expect(() => verifyMetaWebhookSignature(rawBody, undefined, secret)).toThrow(
      'Missing or malformed X-Hub-Signature-256 header',
    );
  });

  it('resolves root .env deterministically and validates opt-in real Meta test config safely', () => {
    const originalCwd = process.cwd();
    const resolvedDefault = resolveRootEnvPath();
    expect(existsSync(resolve(dirname(resolvedDefault), '.env.example'))).toBe(true);

    // Independent of current working directory
    process.chdir(resolve(dirname(resolvedDefault), 'apps/api'));
    try {
      expect(resolveRootEnvPath()).toBe(resolvedDefault);
    } finally {
      process.chdir(originalCwd);
    }

    expect(shouldRunRealMetaTests({ META_RUN_REAL_TESTS: 'false' })).toBe(false);
    expect(shouldRunRealMetaTests({ META_RUN_REAL_TESTS: undefined })).toBe(false);
    expect(shouldRunRealMetaTests({ META_RUN_REAL_TESTS: 'true' })).toBe(true);

    expect(() => getRequiredRealMetaConfig({})).toThrow(
      'Missing required real Meta test environment variable(s): META_TEST_ACCESS_TOKEN, META_TEST_WABA_ID',
    );
    expect(() =>
      getRequiredRealMetaConfig({ META_TEST_ACCESS_TOKEN: 'redacted_token_placeholder' }),
    ).toThrow('Missing required real Meta test environment variable(s): META_TEST_WABA_ID');
  });

  it('sends a single template message, handles errors/timeouts without retries, and redacts secrets & recipients', async () => {
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          messaging_product: 'whatsapp',
          contacts: [{ input: '919999999999', wa_id: '919999999999' }],
          messages: [{ id: 'wamid.test_12345', message_status: 'accepted' }],
        }),
        { status: 200 },
      ),
    );

    const client = new MetaGraphClient({
      graphApiVersion: 'v26.0',
      timeoutMs: 5000,
      fetchFn: mockFetch,
    });

    const result = await client.sendTemplateMessage({
      phoneNumberId: '1234567890123456',
      accessToken: 'secret_test_token_value',
      to: '919999999999',
      templateName: 'verified_template',
      languageCode: 'en_US',
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://graph.facebook.com/v26.0/1234567890123456/messages');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      Authorization: 'Bearer secret_test_token_value',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      messaging_product: 'whatsapp',
      to: '919999999999',
      type: 'template',
      template: {
        name: 'verified_template',
        language: { code: 'en_US' },
      },
    });
    expect(result).toEqual({ messageId: 'wamid.test_12345', messageStatus: 'accepted' });
    expect(JSON.stringify(result)).not.toContain('919999999999');
    expect(JSON.stringify(result)).not.toContain('secret_test_token_value');

    // Meta API error: called exactly once (no retry)
    const errFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { message: 'Recipient not in allowed list', code: 131030 } }),
          { status: 400 },
        ),
      );
    const errClient = new MetaGraphClient({ graphApiVersion: 'v26.0', fetchFn: errFetch });
    await expect(
      errClient.sendTemplateMessage({
        phoneNumberId: '1234567890123456',
        accessToken: 'secret_test_token_value',
        to: '919999999999',
        templateName: 'verified_template',
        languageCode: 'en_US',
      }),
    ).rejects.toThrow('Recipient not in allowed list');
    expect(errFetch).toHaveBeenCalledTimes(1);

    // Timeout: called exactly once (no retry)
    const timeoutErr = new Error('timed out');
    timeoutErr.name = 'TimeoutError';
    const timeoutFetch = vi.fn<typeof fetch>().mockRejectedValueOnce(timeoutErr);
    const timeoutClient = new MetaGraphClient({ graphApiVersion: 'v26.0', fetchFn: timeoutFetch });
    await expect(
      timeoutClient.sendTemplateMessage({
        phoneNumberId: '1234567890123456',
        accessToken: 'secret_test_token_value',
        to: '919999999999',
        templateName: 'verified_template',
        languageCode: 'en_US',
      }),
    ).rejects.toThrow('Meta Graph API request timed out');
    expect(timeoutFetch).toHaveBeenCalledTimes(1);

    // Configuration validation & masking
    expect(() => getSendTestTemplateConfig({})).toThrow(
      'Missing required test-message configuration',
    );
    expect(() =>
      getSendTestTemplateConfig({
        META_TEST_ACCESS_TOKEN: 'tok',
        META_TEST_PHONE_NUMBER_ID: '1234567890123456',
        META_TEST_RECIPIENT_PHONE: '+919999999999',
        META_TEST_TEMPLATE_NAME: 'verified_template',
        META_TEST_TEMPLATE_LANGUAGE: 'en_US',
      }),
    ).toThrow('META_TEST_RECIPIENT_PHONE must be 8-15 E.164 digits without + or spaces');
    expect(maskIdentifier('919999999999', 2)).toBe('**********99');

    // Logger redacts accessToken & recipient fields
    const chunks: string[] = [];
    const stream = new PassThrough();
    stream.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
    const testLogger = createLogger('info', 'meta-redact-test', stream);
    testLogger.info({
      accessToken: 'secret_test_token_value',
      to: '919999999999',
      recipient: '919999999999',
      messageId: 'wamid.test_12345',
    });
    const logOut = chunks.join('');
    expect(logOut).not.toContain('secret_test_token_value');
    expect(logOut).not.toContain('919999999999');
    expect(logOut).toContain('wamid.test_12345');
  });

  it('classifies inbound messages, delivery statuses, template status updates, and other webhook fields without exposing PII', () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: '100200300400',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: {
                  display_phone_number: '15550100000',
                  phone_number_id: '500600700800',
                },
                contacts: [{ profile: { name: 'Alice' }, wa_id: '919876543210' }],
                messages: [
                  {
                    from: '919876543210',
                    id: 'wamid.inbound_1',
                    timestamp: '1733130000',
                    text: { body: 'Sensitive customer message text' },
                    type: 'text',
                  },
                ],
              },
            },
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: {
                  display_phone_number: '15550100000',
                  phone_number_id: '500600700800',
                },
                statuses: [
                  {
                    id: 'wamid.outbound_1',
                    status: 'delivered',
                    timestamp: '1733130010',
                    recipient_id: '919876543210',
                  },
                ],
              },
            },
            {
              field: 'message_template_status_update',
              value: {
                event: 'APPROVED',
                message_template_id: 123456,
              },
            },
            {
              field: 'account_update',
              value: {
                event: 'VERIFIED_ACCOUNT',
              },
            },
          ],
        },
      ],
    };

    const summary = summarizeMetaWebhookPayload(payload);
    expect(summary.object).toBe('whatsapp_business_account');
    expect(summary.entryCount).toBe(1);
    expect(summary.messageCount).toBe(1);
    expect(summary.statusCount).toBe(1);
    expect(summary.templateStatusCount).toBe(1);
    expect(summary.otherFieldCount).toBe(1);
    expect(summary.events).toEqual([
      {
        kind: 'message',
        field: 'messages',
        wabaId: '100200300400',
        phoneNumberId: '500600700800',
        messageId: 'wamid.inbound_1',
        messageType: 'text',
        timestamp: '1733130000',
        hasSenderWaId: true,
      },
      {
        kind: 'status',
        field: 'messages',
        wabaId: '100200300400',
        phoneNumberId: '500600700800',
        messageId: 'wamid.outbound_1',
        status: 'delivered',
        timestamp: '1733130010',
        hasRecipientId: true,
      },
      {
        kind: 'template_status',
        field: 'message_template_status_update',
        wabaId: '100200300400',
        templateEvent: 'APPROVED',
      },
      {
        kind: 'other',
        field: 'account_update',
        wabaId: '100200300400',
      },
    ]);

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('Sensitive customer message text');
    expect(serialized).not.toContain('919876543210');
  });

  it('reads META_EMBEDDED_SIGNUP_CONFIG_ID for Embedded Signup config and handles missing configId', () => {
    const baseEnv = {
      NODE_ENV: 'test',
      APP_DATABASE_URL: 'postgresql://app_user:pw@localhost:5433/db',
      AUTH_DATABASE_URL: 'postgresql://auth_user:pw@localhost:5433/db',
      PLATFORM_ADMIN_DATABASE_URL: 'postgresql://admin_user:pw@localhost:5433/db',
      INGEST_DATABASE_URL: 'postgresql://ingest_user:pw@localhost:5433/db',
      META_APP_ID: 'app_12345',
      META_APP_SECRET: 'secret_should_never_be_exposed',
    };

    const configuredEnv = parseApiEnv({
      ...baseEnv,
      META_EMBEDDED_SIGNUP_CONFIG_ID: 'es_cfg_987654321',
      META_CONFIG_ID: 'legacy_cfg_111',
    });
    const service = new MetaService(
      {} as never,
      new MetaGraphClient({ graphApiVersion: configuredEnv.META_GRAPH_API_VERSION }),
      configuredEnv,
    );
    expect(service.getEmbeddedSignupConfig()).toEqual({
      configured: true,
      mode: 'development',
      appId: 'app_12345',
      configId: 'es_cfg_987654321',
      graphApiVersion: 'v26.0',
      embeddedSignupVersion: 'v4',
      redirectUri: null,
      credentialEncryptionReady: false,
    });

    const missingEnv = parseApiEnv({
      ...baseEnv,
      META_EMBEDDED_SIGNUP_CONFIG_ID: '   ',
    });
    const missingService = new MetaService(
      {} as never,
      new MetaGraphClient({ graphApiVersion: missingEnv.META_GRAPH_API_VERSION }),
      missingEnv,
    );
    expect(missingService.getEmbeddedSignupConfig()).toEqual({
      configured: false,
      mode: 'development',
      appId: 'app_12345',
      configId: null,
      graphApiVersion: 'v26.0',
      embeddedSignupVersion: 'v4',
      redirectUri: null,
      credentialEncryptionReady: false,
    });
  });

  it('returns a clear restart-signup error when Meta rejects an expired or used authorization code', async () => {
    const client = new MetaGraphClient({
      graphApiVersion: 'v27.0',
      appId: '12345',
      appSecret: 'super_secret',
      fetchFn: vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              message: 'This authorization code has been used.',
              type: 'OAuthException',
              code: 100,
            },
          }),
          { status: 400 },
        ),
      ),
    });

    await expect(client.exchangeCodeForToken('used_code_123')).rejects.toMatchObject({
      statusCode: 400,
      code: 'META_OAUTH_CODE_EXPIRED',
    });
  });
});
