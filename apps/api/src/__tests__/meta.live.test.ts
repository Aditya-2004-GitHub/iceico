import { describe, expect, it } from 'vitest';
import { MetaGraphClient } from '../modules/meta/meta.client.js';
import {
  getRequiredRealMetaConfig,
  loadRootEnvIfNeeded,
  shouldRunRealMetaTests,
} from '../modules/meta/meta.live-config.js';

loadRootEnvIfNeeded();

const runRealMetaTests = shouldRunRealMetaTests(process.env);

describe.runIf(runRealMetaTests)('Meta Real Cloud API Integration (Opt-In)', () => {
  it('validates live Meta test token and retrieves test WABA/phone number metadata', async () => {
    const config = getRequiredRealMetaConfig(process.env);

    const client = new MetaGraphClient({
      graphApiVersion: config.graphApiVersion,
      appId: config.appId,
      appSecret: config.appSecret,
    });

    const validation = await client.validateAccessToken(config.accessToken);
    expect(validation.valid).toBe(true);

    const waba = await client.getWabaInfo(config.wabaId, config.accessToken);
    expect(waba.id).toBe(config.wabaId);

    if (config.phoneNumberId) {
      const phone = await client.getPhoneNumberInfo(config.phoneNumberId, config.accessToken);
      expect(phone.id).toBe(config.phoneNumberId);
    }
  });
});
