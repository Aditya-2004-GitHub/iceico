import { createDecipheriv, createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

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

export type OutboundMediaMessageType = 'IMAGE' | 'DOCUMENT' | 'VIDEO';

export interface MetaMediaMetadata {
  id: string;
  url: string;
  mimeType: string;
  sha256?: string;
  fileSize?: number;
}

export interface MetaMediaDownloadResult {
  stream: Readable;
  contentType?: string;
  contentLength?: number;
}

export interface WorkerMetaSender {
  sendTextMessage: (input: {
    phoneNumberId: string;
    accessToken: string;
    to: string;
    body: string;
    previewUrl?: boolean;
    replyToMetaMessageId?: string | null;
    bizOpaqueCallbackData?: string;
  }) => Promise<{ messageId: string }>;
  sendTemplateMessage: (input: {
    phoneNumberId: string;
    accessToken: string;
    to: string;
    templateName: string;
    languageCode: string;
    components?: unknown[];
    replyToMetaMessageId?: string | null;
    bizOpaqueCallbackData?: string;
  }) => Promise<{ messageId: string }>;
  uploadMedia?: (input: {
    phoneNumberId: string;
    accessToken: string;
    body: Readable | Buffer;
    mimeType: string;
    filename: string;
    contentLength?: number;
    signal?: AbortSignal;
  }) => Promise<{ mediaId: string }>;
  sendMediaMessage?: (input: {
    phoneNumberId: string;
    accessToken: string;
    to: string;
    mediaType: OutboundMediaMessageType;
    metaMediaId: string;
    caption?: string | null;
    filename?: string | null;
    replyToMetaMessageId?: string | null;
    bizOpaqueCallbackData?: string;
  }) => Promise<{ messageId: string }>;
  getMediaMetadata?: (input: {
    mediaId: string;
    accessToken: string;
    signal?: AbortSignal;
  }) => Promise<MetaMediaMetadata>;
  downloadMediaStream?: (input: {
    url: string;
    accessToken: string;
    maxBytes: number;
    signal?: AbortSignal;
  }) => Promise<MetaMediaDownloadResult>;
}

const ALLOWED_META_MEDIA_HOST_SUFFIXES = ['.fbsbx.com', '.fbcdn.net', '.whatsapp.net'];
const ALLOWED_META_MEDIA_EXACT_HOSTS = new Set(['lookaside.fbsbx.com', 'graph.facebook.com']);
const IP_LITERAL_REGEX = /^(\d{1,3}\.){3}\d{1,3}$|^\[.*\]$|:/;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const MAX_MEDIA_DOWNLOAD_REDIRECTS = 3;

export function validateMetaMediaUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new WorkerMetaSendError(
      'META_MEDIA_INVALID_URL',
      'Meta media URL is malformed',
      'PERMANENT',
    );
  }

  if (parsed.protocol !== 'https:') {
    throw new WorkerMetaSendError(
      'META_MEDIA_INSECURE_URL',
      'Meta media URL must use HTTPS',
      'PERMANENT',
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new WorkerMetaSendError(
      'META_MEDIA_INVALID_URL',
      'Meta media URL must not contain embedded credentials',
      'PERMANENT',
    );
  }

  if (parsed.port !== '') {
    throw new WorkerMetaSendError(
      'META_MEDIA_UNTRUSTED_PORT',
      'Meta media URL must not specify a non-default port',
      'PERMANENT',
    );
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || IP_LITERAL_REGEX.test(host)) {
    throw new WorkerMetaSendError(
      'META_MEDIA_UNTRUSTED_HOST',
      'Meta media URL host is not an allowed Meta CDN domain',
      'PERMANENT',
    );
  }

  const allowed =
    ALLOWED_META_MEDIA_EXACT_HOSTS.has(host) ||
    ALLOWED_META_MEDIA_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
  if (!allowed) {
    throw new WorkerMetaSendError(
      'META_MEDIA_UNTRUSTED_HOST',
      'Meta media URL host is not an allowed Meta CDN domain',
      'PERMANENT',
    );
  }

  return parsed;
}

export function createWorkerMetaSender(
  graphApiVersion: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 10_000,
  mediaUploadTimeoutMs = 120_000,
): WorkerMetaSender {
  const baseUrl = `https://graph.facebook.com/${graphApiVersion}`;
  const rateLimitCodes = new Set([4, 17, 32, 613, 80007, 130429, 131056]);

  function throwClassifiedFetchError(err: unknown, retryableOnInterrupt: boolean): never {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new WorkerMetaSendError(
        retryableOnInterrupt ? 'META_MEDIA_UPLOAD_TIMEOUT' : 'META_API_AMBIGUOUS_TIMEOUT',
        retryableOnInterrupt
          ? 'Meta media upload timed out; safe to retry'
          : 'Meta Cloud API request timed out after dispatch; delivery state is ambiguous',
        retryableOnInterrupt ? 'TRANSIENT' : 'AMBIGUOUS_TIMEOUT',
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
      retryableOnInterrupt ? 'META_MEDIA_UPLOAD_NETWORK' : 'META_API_AMBIGUOUS_NETWORK',
      retryableOnInterrupt
        ? 'Network connection interrupted during Meta media upload; safe to retry'
        : 'Network connection interrupted after request dispatch; delivery state is ambiguous',
      retryableOnInterrupt ? 'TRANSIENT' : 'AMBIGUOUS_NETWORK',
      netCode,
    );
  }

  async function parseMetaJsonResponse(response: Response): Promise<unknown> {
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

    return body;
  }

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
      throwClassifiedFetchError(err, false);
    }

    const body = await parseMetaJsonResponse(response);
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

  async function uploadMedia(input: {
    phoneNumberId: string;
    accessToken: string;
    body: Readable | Buffer;
    mimeType: string;
    filename: string;
    contentLength?: number;
    signal?: AbortSignal;
  }): Promise<{ mediaId: string }> {
    const boundary = `----ICEICOMediaBoundary${randomUUID().replace(/-/g, '')}`;
    const safeFilename = input.filename.replace(/["\r\n\0]/g, '_').trim() || 'attachment';
    const safeMimeType = input.mimeType.replace(/[\r\n\0]/g, '').trim();

    const preamble = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="messaging_product"\r\n\r\n` +
        `whatsapp\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="type"\r\n\r\n` +
        `${safeMimeType}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${safeFilename}"\r\n` +
        `Content-Type: ${safeMimeType}\r\n\r\n`,
      'utf8',
    );
    const trailer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');

    async function* generateMultipartChunks(): AsyncGenerator<Buffer> {
      yield preamble;
      if (Buffer.isBuffer(input.body)) {
        yield input.body;
      } else {
        for await (const chunk of input.body) {
          yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        }
      }
      yield trailer;
    }

    const multipartReadable = Readable.from(generateMultipartChunks());
    const webStream = Readable.toWeb(multipartReadable) as unknown as RequestInit['body'];
    const timeoutSignal = AbortSignal.timeout(mediaUploadTimeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${input.accessToken}`,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
    };
    if (typeof input.contentLength === 'number' && Number.isFinite(input.contentLength)) {
      headers['Content-Length'] = String(preamble.length + input.contentLength + trailer.length);
    }

    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}/${encodeURIComponent(input.phoneNumberId)}/media`, {
        method: 'POST',
        headers,
        body: webStream,
        duplex: 'half',
        signal,
      } as RequestInit & { duplex: 'half' });
    } catch (err) {
      throwClassifiedFetchError(err, true);
    } finally {
      for (const stream of [multipartReadable, input.body]) {
        if (!Buffer.isBuffer(stream)) {
          try {
            if (!stream.destroyed) {
              stream.destroy();
            }
          } catch {
            // Preserve the original upload error if stream teardown fails.
          }
        }
      }
    }

    const body = await parseMetaJsonResponse(response);
    const mediaId = (body as { id?: string })?.id;
    if (!mediaId) {
      throw new WorkerMetaSendError(
        'META_API_INVALID_RESPONSE',
        'Meta Cloud API media upload response missing id',
        'PERMANENT',
      );
    }

    return { mediaId };
  }

  async function getMediaMetadata(input: {
    mediaId: string;
    accessToken: string;
    signal?: AbortSignal;
  }): Promise<MetaMediaMetadata> {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}/${encodeURIComponent(input.mediaId)}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${input.accessToken}`,
        },
        signal,
      });
    } catch (err) {
      throwClassifiedFetchError(err, true);
    }

    if (response.status === 401 || response.status === 403) {
      throw new WorkerMetaSendError(
        'META_MEDIA_UNAUTHORIZED',
        `Meta media metadata request unauthorized (HTTP ${response.status})`,
        'PERMANENT',
        String(response.status),
      );
    }
    if (response.status === 404) {
      throw new WorkerMetaSendError(
        'META_MEDIA_NOT_FOUND',
        'Meta media ID not found or expired',
        'PERMANENT',
        '404',
      );
    }

    const body = (await parseMetaJsonResponse(response)) as {
      id?: unknown;
      url?: unknown;
      mime_type?: unknown;
      sha256?: unknown;
      file_size?: unknown;
    };

    const rawUrl = typeof body?.url === 'string' ? body.url.trim() : '';
    const rawMime = typeof body?.mime_type === 'string' ? body.mime_type.trim() : '';
    if (!rawUrl || !rawMime) {
      throw new WorkerMetaSendError(
        'META_MEDIA_INVALID_METADATA',
        'Meta media metadata response missing url or mime_type',
        'PERMANENT',
      );
    }

    const validatedUrl = validateMetaMediaUrl(rawUrl);
    const normalizedMime = rawMime.split(';')[0]!.trim().toLowerCase();
    const sha256 =
      typeof body?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(body.sha256.trim())
        ? body.sha256.trim().toLowerCase()
        : undefined;
    const fileSize =
      typeof body?.file_size === 'number' && Number.isFinite(body.file_size) && body.file_size > 0
        ? Math.trunc(body.file_size)
        : undefined;

    return {
      id:
        typeof body?.id === 'string' && body.id.trim().length > 0 ? body.id.trim() : input.mediaId,
      url: validatedUrl.toString(),
      mimeType: normalizedMime,
      sha256,
      fileSize,
    };
  }

  async function downloadMediaStream(input: {
    url: string;
    accessToken: string;
    maxBytes: number;
    signal?: AbortSignal;
  }): Promise<MetaMediaDownloadResult> {
    let currentUrl = validateMetaMediaUrl(input.url);
    const timeoutSignal = AbortSignal.timeout(mediaUploadTimeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;

    let response: Response | null = null;
    for (let redirectCount = 0; redirectCount <= MAX_MEDIA_DOWNLOAD_REDIRECTS; redirectCount += 1) {
      try {
        response = await fetchFn(currentUrl.toString(), {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${input.accessToken}`,
          },
          redirect: 'manual',
          signal,
        });
      } catch (err) {
        throwClassifiedFetchError(err, true);
      }

      if (REDIRECT_STATUS_CODES.has(response.status)) {
        const location = response.headers.get('location');
        if (response.body) {
          await response.body.cancel().catch(() => {});
        }
        if (!location || redirectCount === MAX_MEDIA_DOWNLOAD_REDIRECTS) {
          throw new WorkerMetaSendError(
            'META_MEDIA_REDIRECT_FAILED',
            'Meta media download exceeded allowed redirects or omitted Location',
            'TRANSIENT',
          );
        }
        let resolvedNext: URL;
        try {
          resolvedNext = new URL(location, currentUrl);
        } catch {
          throw new WorkerMetaSendError(
            'META_MEDIA_UNTRUSTED_REDIRECT',
            'Meta media redirect Location is malformed',
            'PERMANENT',
          );
        }
        currentUrl = validateMetaMediaUrl(resolvedNext.toString());
        continue;
      }

      break;
    }

    if (!response) {
      throw new WorkerMetaSendError(
        'META_MEDIA_DOWNLOAD_FAILED',
        'Meta media download returned no response',
        'TRANSIENT',
      );
    }

    if (response.status === 401 || response.status === 403 || response.status === 404) {
      if (response.body) {
        await response.body.cancel().catch(() => {});
      }
      // Temporary CDN URLs expire after ~5 minutes; retry with fresh GET /{MEDIA_ID} metadata.
      throw new WorkerMetaSendError(
        'META_MEDIA_URL_EXPIRED_OR_DENIED',
        `Meta media download returned HTTP ${response.status}; fresh metadata required`,
        'TRANSIENT',
        String(response.status),
      );
    }

    if (response.status === 429) {
      const retryAfterRaw = response.headers.get('retry-after');
      const retryAfterSec = retryAfterRaw !== null ? Number(retryAfterRaw) : undefined;
      if (response.body) {
        await response.body.cancel().catch(() => {});
      }
      throw new WorkerMetaSendError(
        'META_RATE_LIMITED',
        'Meta media download rate limited (HTTP 429)',
        'RATE_LIMITED',
        '429',
        Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
      );
    }

    if (response.status >= 500) {
      if (response.body) {
        await response.body.cancel().catch(() => {});
      }
      throw new WorkerMetaSendError(
        'META_API_TRANSIENT',
        `Meta media download failed with HTTP ${response.status}`,
        'TRANSIENT',
        String(response.status),
      );
    }

    if (!response.ok || !response.body) {
      if (response.body) {
        await response.body.cancel().catch(() => {});
      }
      throw new WorkerMetaSendError(
        'META_MEDIA_INVALID_DOWNLOAD_RESPONSE',
        `Meta media download returned unexpected HTTP ${response.status}`,
        'PERMANENT',
        String(response.status),
      );
    }

    const rawLength = response.headers.get('content-length');
    let contentLength: number | undefined;
    if (rawLength !== null) {
      const parsedLength = Number(rawLength);
      if (Number.isFinite(parsedLength) && parsedLength >= 0) {
        contentLength = Math.trunc(parsedLength);
        if (contentLength === 0) {
          await response.body.cancel().catch(() => {});
          throw new WorkerMetaSendError(
            'EMPTY_MEDIA_FILE',
            'Downloaded Meta media file is empty',
            'PERMANENT',
          );
        }
        if (contentLength > input.maxBytes) {
          await response.body.cancel().catch(() => {});
          throw new WorkerMetaSendError(
            'MEDIA_FILE_TOO_LARGE',
            `Inbound media Content-Length (${contentLength}) exceeds maximum allowed ${input.maxBytes} bytes`,
            'PERMANENT',
          );
        }
      }
    }

    const stream = Readable.fromWeb(
      response.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
    );
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();

    return {
      stream,
      contentType,
      contentLength,
    };
  }

  return {
    sendTextMessage: (input) =>
      postMessage(input.phoneNumberId, input.accessToken, {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: input.to,
        type: 'text',
        text: { preview_url: Boolean(input.previewUrl), body: input.body },
        ...(input.replyToMetaMessageId
          ? { context: { message_id: input.replyToMetaMessageId } }
          : {}),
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
        ...(input.replyToMetaMessageId
          ? { context: { message_id: input.replyToMetaMessageId } }
          : {}),
        ...(input.bizOpaqueCallbackData
          ? { biz_opaque_callback_data: input.bizOpaqueCallbackData }
          : {}),
      });
    },
    uploadMedia,
    sendMediaMessage: (input) => {
      const typeKey = input.mediaType.toLowerCase() as 'image' | 'document' | 'video';
      const mediaObject: Record<string, unknown> = {
        id: input.metaMediaId,
      };
      if (input.caption && input.caption.trim().length > 0) {
        mediaObject['caption'] = input.caption.trim();
      }
      if (input.mediaType === 'DOCUMENT' && input.filename && input.filename.trim().length > 0) {
        mediaObject['filename'] = input.filename.trim();
      }
      return postMessage(input.phoneNumberId, input.accessToken, {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: input.to,
        type: typeKey,
        [typeKey]: mediaObject,
        ...(input.replyToMetaMessageId
          ? { context: { message_id: input.replyToMetaMessageId } }
          : {}),
        ...(input.bizOpaqueCallbackData
          ? { biz_opaque_callback_data: input.bizOpaqueCallbackData }
          : {}),
      });
    },
    getMediaMetadata,
    downloadMediaStream,
  };
}
