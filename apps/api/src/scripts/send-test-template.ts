import { createLogger } from '../common/logger/logger.js';
import { MetaGraphClient } from '../modules/meta/meta.client.js';
import {
  getSendTestTemplateConfig,
  loadRootEnvIfNeeded,
  maskIdentifier,
} from '../modules/meta/meta.live-config.js';

function parseCliOverrides(argv: string[]): { templateName?: string; languageCode?: string } {
  const overrides: { templateName?: string; languageCode?: string } = {};
  for (const arg of argv) {
    if (arg.startsWith('--template=')) {
      overrides.templateName = arg.slice('--template='.length);
    } else if (arg.startsWith('--language=')) {
      overrides.languageCode = arg.slice('--language='.length);
    }
  }
  return overrides;
}

async function main(): Promise<void> {
  loadRootEnvIfNeeded();
  const logger = createLogger(process.env['LOG_LEVEL'] ?? 'info', 'meta-test-send');
  const overrides = parseCliOverrides(process.argv.slice(2));
  const config = getSendTestTemplateConfig(process.env, overrides);

  const client = new MetaGraphClient({
    graphApiVersion: config.graphApiVersion,
    timeoutMs: 10_000,
  });

  logger.info(
    {
      graphApiVersion: config.graphApiVersion,
      senderPhoneNumberId: maskIdentifier(config.phoneNumberId, 4),
      recipient: maskIdentifier(config.recipientPhone, 2),
      templateName: config.templateName,
      languageCode: config.languageCode,
    },
    'Sending single Phase 5 WhatsApp Cloud API test template message',
  );

  const result = await client.sendTemplateMessage({
    phoneNumberId: config.phoneNumberId,
    accessToken: config.accessToken,
    to: config.recipientPhone,
    templateName: config.templateName,
    languageCode: config.languageCode,
  });

  logger.info(
    {
      messageId: result.messageId,
      messageStatus: result.messageStatus ?? 'accepted',
    },
    'WhatsApp Cloud API test template message accepted',
  );
}

main().catch((err) => {
  const safeMessage = err instanceof Error ? err.message : 'Unknown error';
  console.error('Test message send failed:', safeMessage);
  process.exit(1);
});
