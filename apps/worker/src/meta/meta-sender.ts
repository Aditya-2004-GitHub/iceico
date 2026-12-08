import { createDecipheriv, createHash } from 'node:crypto';

const PREFIX = 'enc:v1:';

function deriveKey(secret: string): Buffer {
  return createHash('sha256').update(`meta-cred-v1:${secret}`).digest();
}

function tryDecryptWithSecret(
  iv: Buffer,
  tag: Buffer,
  encrypted: Buffer,
  secret: string,
): string | null {
  try {
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(secret), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export function decryptWorkerMetaCredential(
  credentialRef: string | null,
  secret: string,
  previousSecret?: string,
): string | null {
  if (!credentialRef || !credentialRef.startsWith(PREFIX)) {
    return null;
  }
  const parts = credentialRef.slice(PREFIX.length).split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [ivB64, tagB64, dataB64] = parts as [string, string, string];
  const iv = Buffer.from(ivB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  const encrypted = Buffer.from(dataB64, 'base64url');
  if (iv.length !== 12 || tag.length !== 16 || encrypted.length === 0) {
    return null;
  }

  const primary = tryDecryptWithSecret(iv, tag, encrypted, secret);
  if (primary !== null) return primary;
  if (previousSecret) return tryDecryptWithSecret(iv, tag, encrypted, previousSecret);
  return null;
}

export type WorkerMetaErrorCategory =
  'PERMANENT' | 'TRANSIENT' | 'RATE_LIMITED' | 'AMBIGUOUS_TIMEOUT' | 'AMBIGUOUS_NETWORK';

const PRE_CONNECT_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

function extractErrorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const rec = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof rec.code === 'string') return rec.code;
  if (typeof rec.cause?.code === 'string') return rec.cause.code;
  return undefined;
}

export class WorkerMetaSendError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly category: WorkerMetaErrorCategory,
    public readonly providerCode?: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'WorkerMetaSendError';
  }
}

export interface WorkerMetaSender {
  sendTextMessage: (input: {
    phoneNumberId: string;
    accessToken: string;
    to: string;
    body: string;
    previewUrl?: boolean;
    bizOpaqueCallbackData?: string;
  }) => Promise<{ messageId: string }>;
  sendTemplateMessage: (input: {
    phoneNumberId: string;
    accessToken: string;
    to: string;
    templateName: string;
    languageCode: string;
    components?: unknown[];
    bizOpaqueCallbackData?: string;
  }) => Promise<{ messageId: string }>;
}

export function createWorkerMetaSender(
  graphApiVersion: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 10_000,
): WorkerMetaSender {
  const baseUrl = `https://graph.facebook.com/${graphApiVersion}`;
  const rateLimitCodes = new Set([4, 17, 32, 613, 80007, 130429, 131056]);

  async function postMessage(
    phoneNumberId: string,
    accessToken: string,
    payload: Record<string, unknown>,
  ): Promise<{ messageId: string }> {
    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}/${encodeURIComponent(phoneNumberId)}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new WorkerMetaSendError(
          'META_API_AMBIGUOUS_TIMEOUT',
          'Meta Cloud API request timed out after dispatch; delivery state is ambiguous',
          'AMBIGUOUS_TIMEOUT',
        );
      }
      const netCode = extractErrorCode(err);
      if (netCode && PRE_CONNECT_ERROR_CODES.has(netCode)) {
        throw new WorkerMetaSendError(
          'META_API_NETWORK_ERROR',
          'Unable to reach Meta Cloud API before dispatch',
          'TRANSIENT',
          netCode,
        );
      }
      throw new WorkerMetaSendError(
        'META_API_AMBIGUOUS_NETWORK',
        'Network connection interrupted after request dispatch; delivery state is ambiguous',
        'AMBIGUOUS_NETWORK',
        netCode,
      );
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new WorkerMetaSendError(
        'META_API_INVALID_RESPONSE',
        'Meta Cloud API returned non-JSON body',
        response.status >= 500 ? 'TRANSIENT' : 'PERMANENT',
      );
    }

    if (!response.ok) {
      const metaErr = (body as { error?: { message?: string; code?: number } })?.error;
      const providerCode =
        metaErr?.code !== undefined ? String(metaErr.code) : String(response.status);
      const safeMessage = metaErr?.message ?? `Meta Cloud API returned HTTP ${response.status}`;
      const retryAfterRaw = response.headers.get('retry-after');
      const retryAfterSec = retryAfterRaw !== null ? Number(retryAfterRaw) : undefined;

      if (
        response.status === 429 ||
        (metaErr?.code !== undefined && rateLimitCodes.has(metaErr.code))
      ) {
        throw new WorkerMetaSendError(
          'META_RATE_LIMITED',
          safeMessage,
          'RATE_LIMITED',
          providerCode,
          Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
        );
      }

      if (response.status >= 500) {
        throw new WorkerMetaSendError('META_API_TRANSIENT', safeMessage, 'TRANSIENT', providerCode);
      }

      throw new WorkerMetaSendError('META_API_PERMANENT', safeMessage, 'PERMANENT', providerCode);
    }

    const msgId = (body as { messages?: Array<{ id?: string }> })?.messages?.[0]?.id;
    if (!msgId) {
      throw new WorkerMetaSendError(
        'META_API_INVALID_RESPONSE',
        'Meta Cloud API response missing messages[0].id',
        'PERMANENT',
      );
    }

    return { messageId: msgId };
  }

  return {
    sendTextMessage: (input) =>
      postMessage(input.phoneNumberId, input.accessToken, {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: input.to,
        type: 'text',
        text: { preview_url: Boolean(input.previewUrl), body: input.body },
        ...(input.bizOpaqueCallbackData
          ? { biz_opaque_callback_data: input.bizOpaqueCallbackData }
          : {}),
      }),
    sendTemplateMessage: (input) => {
      const tpl: Record<string, unknown> = {
        name: input.templateName,
        language: { code: input.languageCode },
      };
      if (input.components && input.components.length > 0) {
        tpl['components'] = input.components;
      }
      return postMessage(input.phoneNumberId, input.accessToken, {
        messaging_product: 'whatsapp',
        to: input.to,
        type: 'template',
        template: tpl,
        ...(input.bizOpaqueCallbackData
          ? { biz_opaque_callback_data: input.bizOpaqueCallbackData }
          : {}),
      });
    },
  };
}
