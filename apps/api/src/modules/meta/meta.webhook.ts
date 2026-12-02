import { createHmac, timingSafeEqual } from 'node:crypto';
import { ForbiddenError, UnauthorizedError } from '../../common/errors/app-error.js';
import type { MetaWebhookVerifyQueryDto } from './meta.schema.js';

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export function verifyMetaWebhookChallenge(
  query: MetaWebhookVerifyQueryDto,
  expectedVerifyToken: string | undefined,
): string {
  if (!expectedVerifyToken) {
    throw new ForbiddenError(
      'META_WEBHOOK_VERIFY_TOKEN is not configured',
      'META_WEBHOOK_NOT_CONFIGURED',
    );
  }

  const mode = query['hub.mode'];
  const token = query['hub.verify_token'];
  const challenge = query['hub.challenge'];

  if (
    mode !== 'subscribe' ||
    typeof token !== 'string' ||
    typeof challenge !== 'string' ||
    !constantTimeEquals(token, expectedVerifyToken)
  ) {
    throw new ForbiddenError('Invalid Meta webhook verify token', 'META_WEBHOOK_VERIFY_FAILED');
  }

  return challenge;
}

export function verifyMetaWebhookSignature(
  rawBody: Buffer | undefined,
  signatureHeader: string | undefined,
  appSecret: string | undefined,
): void {
  if (!appSecret) {
    throw new UnauthorizedError('META_APP_SECRET is not configured', 'META_WEBHOOK_NOT_CONFIGURED');
  }

  if (!rawBody || !signatureHeader || !signatureHeader.startsWith('sha256=')) {
    throw new UnauthorizedError(
      'Missing or malformed X-Hub-Signature-256 header',
      'META_WEBHOOK_SIGNATURE_INVALID',
    );
  }

  const providedHex = signatureHeader.slice('sha256='.length);
  const expectedHex = createHmac('sha256', appSecret).update(rawBody).digest('hex');

  if (!constantTimeEquals(providedHex, expectedHex)) {
    throw new UnauthorizedError('Invalid Meta webhook signature', 'META_WEBHOOK_SIGNATURE_INVALID');
  }
}

export interface MetaWebhookClassifiedEvent {
  kind: 'message' | 'status' | 'template_status' | 'other';
  field: string;
  wabaId?: string;
  phoneNumberId?: string;
  messageId?: string;
  messageType?: string;
  status?: string;
  timestamp?: string;
  hasSenderWaId?: boolean;
  hasRecipientId?: boolean;
  templateEvent?: string;
}

export interface MetaWebhookSummary {
  object: string;
  entryCount: number;
  messageCount: number;
  statusCount: number;
  templateStatusCount: number;
  otherFieldCount: number;
  events: MetaWebhookClassifiedEvent[];
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function asString(val: unknown): string | undefined {
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

/**
 * Classifies Meta webhook events without exposing message text, personal phone numbers,
 * tokens, or full raw payloads.
 */
export function summarizeMetaWebhookPayload(payload: unknown): MetaWebhookSummary {
  const root = asRecord(payload);
  const object = asString(root?.['object']) ?? 'unknown';
  const entries = Array.isArray(root?.['entry']) ? root['entry'] : [];

  const events: MetaWebhookClassifiedEvent[] = [];
  let messageCount = 0;
  let statusCount = 0;
  let templateStatusCount = 0;
  let otherFieldCount = 0;

  for (const rawEntry of entries) {
    const entry = asRecord(rawEntry);
    const wabaId = asString(entry?.['id']);
    const changes = Array.isArray(entry?.['changes']) ? entry['changes'] : [];

    for (const rawChange of changes) {
      const change = asRecord(rawChange);
      const field = asString(change?.['field']) ?? 'unknown';
      const value = asRecord(change?.['value']);

      if (field === 'messages' && value) {
        const metadata = asRecord(value['metadata']);
        const phoneNumberId = asString(metadata?.['phone_number_id']);
        const messages = Array.isArray(value['messages']) ? value['messages'] : [];
        const statuses = Array.isArray(value['statuses']) ? value['statuses'] : [];

        for (const rawMsg of messages) {
          const msg = asRecord(rawMsg);
          if (!msg) continue;
          messageCount += 1;
          events.push({
            kind: 'message',
            field,
            wabaId,
            phoneNumberId,
            messageId: asString(msg['id']),
            messageType: asString(msg['type']),
            timestamp: asString(msg['timestamp']),
            hasSenderWaId: Boolean(asString(msg['from'])),
          });
        }

        for (const rawStatus of statuses) {
          const st = asRecord(rawStatus);
          if (!st) continue;
          statusCount += 1;
          events.push({
            kind: 'status',
            field,
            wabaId,
            phoneNumberId,
            messageId: asString(st['id']),
            status: asString(st['status']),
            timestamp: asString(st['timestamp']),
            hasRecipientId: Boolean(asString(st['recipient_id'])),
          });
        }
      } else if (field === 'message_template_status_update') {
        templateStatusCount += 1;
        events.push({
          kind: 'template_status',
          field,
          wabaId,
          templateEvent: asString(value?.['event']),
        });
      } else {
        otherFieldCount += 1;
        events.push({
          kind: 'other',
          field,
          wabaId,
        });
      }
    }
  }

  return {
    object,
    entryCount: entries.length,
    messageCount,
    statusCount,
    templateStatusCount,
    otherFieldCount,
    events,
  };
}
