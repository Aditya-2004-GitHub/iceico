import { AppError } from '../../common/errors/app-error.js';

export interface MetaGraphClientOptions {
  graphApiVersion: string;
  appId?: string;
  appSecret?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface MetaTokenValidationResult {
  valid: boolean;
  appId?: string;
  type?: string;
  scopes: string[];
  expiresAt?: string;
  userId?: string;
  errorMessage?: string;
}

export interface MetaOAuthTokenResult {
  accessToken: string;
  tokenType?: string;
  expiresIn?: number;
}

export interface MetaWabaInfo {
  id: string;
  name: string;
  currency?: string;
  timezoneId?: string;
  messageTemplateNamespace?: string;
}

export interface MetaPhoneNumberInfo {
  id: string;
  displayPhoneNumber: string;
  verifiedName?: string;
  qualityRating?: string;
  status?: string;
}

export interface SendTemplateMessageInput {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  templateName: string;
  languageCode: string;
  components?: unknown[];
}

export interface SendTextMessageInput {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  body: string;
  previewUrl?: boolean;
}

export type MetaSendErrorCategory =
  'PERMANENT' | 'TRANSIENT' | 'RATE_LIMITED' | 'AMBIGUOUS_TIMEOUT';

export class MetaSendError extends AppError {
  constructor(
    statusCode: number,
    code: string,
    message: string,
    public readonly category: MetaSendErrorCategory,
    public readonly providerCode?: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(statusCode, code, message);
    this.name = 'MetaSendError';
  }
}

export interface SendTemplateMessageResult {
  messageId: string;
  messageStatus?: string;
}

export interface MetaTemplateInfo {
  id: string;
  name: string;
  language: string;
  category: string;
  status: string;
  components: unknown[];
  qualityScore?: unknown;
  rejectedReason?: string;
}

export interface ListMessageTemplatesResult {
  templates: MetaTemplateInfo[];
  pagesFetched: number;
}

interface MetaErrorEnvelope {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
    fbtrace_id?: string;
  };
}

export class MetaGraphClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly appId?: string;
  private readonly appSecret?: string;

  constructor(options: MetaGraphClientOptions) {
    this.baseUrl = `https://graph.facebook.com/${options.graphApiVersion}`;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchFn = options.fetchFn ?? fetch;
    this.appId = options.appId;
    this.appSecret = options.appSecret;
  }

  private async requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
      ) {
        throw new AppError(504, 'META_API_TIMEOUT', 'Meta Graph API request timed out');
      }
      throw new AppError(502, 'META_API_NETWORK_ERROR', 'Unable to reach Meta Graph API');
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new AppError(502, 'META_API_INVALID_RESPONSE', 'Meta Graph API returned non-JSON body');
    }

    if (!response.ok) {
      const metaErr = (body as MetaErrorEnvelope)?.error;
      const safeMessage = metaErr?.message ?? `Meta Graph API returned HTTP ${response.status}`;
      throw new AppError(502, 'META_API_ERROR', safeMessage, [
        {
          code: metaErr?.code !== undefined ? String(metaErr.code) : String(response.status),
          message: safeMessage,
        },
      ]);
    }

    return body as T;
  }

  async exchangeCodeForToken(code: string, redirectUri?: string): Promise<MetaOAuthTokenResult> {
    if (!this.appId || !this.appSecret) {
      throw new AppError(
        503,
        'META_NOT_CONFIGURED',
        'META_APP_ID and META_APP_SECRET must be configured for token exchange',
      );
    }

    const params = new URLSearchParams({
      client_id: this.appId,
      client_secret: this.appSecret,
      code,
    });
    if (redirectUri) {
      params.set('redirect_uri', redirectUri);
    }

    let raw: {
      access_token?: string;
      token_type?: string;
      expires_in?: number;
    };
    try {
      raw = await this.requestJson<{
        access_token?: string;
        token_type?: string;
        expires_in?: number;
      }>(`${this.baseUrl}/oauth/access_token?${params.toString()}`, { method: 'GET' });
    } catch (error) {
      if (
        error instanceof AppError &&
        error.code === 'META_API_ERROR' &&
        /expired|has been used|invalid verification code/i.test(error.message)
      ) {
        throw new AppError(
          400,
          'META_OAUTH_CODE_EXPIRED',
          'Your Meta authorization code has expired or was already used. Please click Connect WhatsApp Account to restart signup.',
        );
      }
      throw error;
    }

    if (!raw.access_token) {
      throw new AppError(
        502,
        'META_API_INVALID_RESPONSE',
        'Meta OAuth exchange did not return an access_token',
      );
    }

    return {
      accessToken: raw.access_token,
      tokenType: raw.token_type,
      expiresIn: raw.expires_in,
    };
  }

  async validateAccessToken(accessToken: string): Promise<MetaTokenValidationResult> {
    if (this.appId && this.appSecret) {
      const params = new URLSearchParams({
        input_token: accessToken,
        access_token: `${this.appId}|${this.appSecret}`,
      });
      const raw = await this.requestJson<{
        data?: {
          is_valid?: boolean;
          app_id?: string;
          type?: string;
          scopes?: string[];
          expires_at?: number;
          user_id?: string;
          error?: { message?: string };
        };
      }>(`${this.baseUrl}/debug_token?${params.toString()}`, { method: 'GET' });

      const data = raw.data;
      if (!data) {
        return { valid: false, scopes: [], errorMessage: 'Missing debug_token data' };
      }

      return {
        valid: Boolean(data.is_valid),
        appId: data.app_id,
        type: data.type,
        scopes: Array.isArray(data.scopes) ? data.scopes : [],
        expiresAt:
          typeof data.expires_at === 'number' && data.expires_at > 0
            ? new Date(data.expires_at * 1000).toISOString()
            : undefined,
        userId: data.user_id,
        errorMessage: data.error?.message,
      };
    }

    // Fallback check when app secret is omitted in local test mode: verify /me with Bearer token
    const me = await this.requestJson<{ id?: string }>(`${this.baseUrl}/me?fields=id`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    return {
      valid: Boolean(me.id),
      scopes: [],
      userId: me.id,
    };
  }

  async getWabaInfo(wabaId: string, accessToken: string): Promise<MetaWabaInfo> {
    const params = new URLSearchParams({
      fields: 'id,name,currency,timezone_id,message_template_namespace',
    });
    const raw = await this.requestJson<{
      id?: string;
      name?: string;
      currency?: string;
      timezone_id?: string;
      message_template_namespace?: string;
    }>(`${this.baseUrl}/${encodeURIComponent(wabaId)}?${params.toString()}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!raw.id) {
      throw new AppError(502, 'META_API_INVALID_RESPONSE', 'Meta WABA response missing id');
    }

    return {
      id: raw.id,
      name: raw.name ?? `WABA ${raw.id}`,
      currency: raw.currency,
      timezoneId: raw.timezone_id,
      messageTemplateNamespace: raw.message_template_namespace,
    };
  }

  async listPhoneNumbers(wabaId: string, accessToken: string): Promise<MetaPhoneNumberInfo[]> {
    const params = new URLSearchParams({
      fields: 'id,display_phone_number,verified_name,quality_rating,status',
    });
    const raw = await this.requestJson<{
      data?: Array<{
        id?: string;
        display_phone_number?: string;
        verified_name?: string;
        quality_rating?: string;
        status?: string;
      }>;
    }>(`${this.baseUrl}/${encodeURIComponent(wabaId)}/phone_numbers?${params.toString()}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    return (raw.data ?? [])
      .filter(
        (
          item,
        ): item is {
          id: string;
          display_phone_number?: string;
          verified_name?: string;
          quality_rating?: string;
          status?: string;
        } => Boolean(item.id),
      )
      .map((item) => ({
        id: item.id,
        displayPhoneNumber: item.display_phone_number ?? 'Unknown',
        verifiedName: item.verified_name,
        qualityRating: item.quality_rating,
        status: item.status,
      }));
  }

  async getPhoneNumberInfo(
    phoneNumberId: string,
    accessToken: string,
  ): Promise<MetaPhoneNumberInfo> {
    const params = new URLSearchParams({
      fields: 'id,display_phone_number,verified_name,quality_rating,status',
    });
    const raw = await this.requestJson<{
      id?: string;
      display_phone_number?: string;
      verified_name?: string;
      quality_rating?: string;
      status?: string;
    }>(`${this.baseUrl}/${encodeURIComponent(phoneNumberId)}?${params.toString()}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!raw.id) {
      throw new AppError(502, 'META_API_INVALID_RESPONSE', 'Meta phone number response missing id');
    }

    return {
      id: raw.id,
      displayPhoneNumber: raw.display_phone_number ?? 'Unknown',
      verifiedName: raw.verified_name,
      qualityRating: raw.quality_rating,
      status: raw.status,
    };
  }

  /**
   * Sends a single WhatsApp text message via Meta Cloud API.
   * Performs exactly one POST request with strict timeout and zero automatic retries.
   */
  async sendTextMessage(input: SendTextMessageInput): Promise<SendTemplateMessageResult> {
    if (!/^\d{6,32}$/.test(input.phoneNumberId)) {
      throw new MetaSendError(
        400,
        'META_CONFIG_INVALID',
        'Invalid Meta sender phoneNumberId',
        'PERMANENT',
      );
    }
    if (!/^\d{8,15}$/.test(input.to)) {
      throw new MetaSendError(
        400,
        'META_RECIPIENT_INVALID',
        'Recipient phone must be 8-15 digits without + or formatting',
        'PERMANENT',
      );
    }
    if (!input.accessToken.trim()) {
      throw new MetaSendError(
        400,
        'META_CONFIG_INVALID',
        'Meta accessToken is required',
        'PERMANENT',
      );
    }
    if (!input.body.trim() || input.body.length > 4096) {
      throw new MetaSendError(
        400,
        'META_MESSAGE_INVALID',
        'Text message body must be between 1 and 4096 characters',
        'PERMANENT',
      );
    }

    return this.executeSendPost(input.phoneNumberId, input.accessToken, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: input.to,
      type: 'text',
      text: {
        preview_url: Boolean(input.previewUrl),
        body: input.body,
      },
    });
  }

  /**
   * Sends a single WhatsApp template message via Meta Cloud API.
   * Performs exactly one POST request with strict timeout and zero automatic retries.
   */
  async sendTemplateMessage(input: SendTemplateMessageInput): Promise<SendTemplateMessageResult> {
    if (!/^\d{6,32}$/.test(input.phoneNumberId)) {
      throw new MetaSendError(
        400,
        'META_CONFIG_INVALID',
        'Invalid Meta sender phoneNumberId',
        'PERMANENT',
      );
    }
    if (!/^\d{8,15}$/.test(input.to)) {
      throw new MetaSendError(
        400,
        'META_RECIPIENT_INVALID',
        'Recipient phone must be 8-15 digits without + or formatting',
        'PERMANENT',
      );
    }
    if (!input.accessToken.trim()) {
      throw new MetaSendError(
        400,
        'META_CONFIG_INVALID',
        'Meta accessToken is required',
        'PERMANENT',
      );
    }
    if (!input.templateName.trim() || !input.languageCode.trim()) {
      throw new MetaSendError(
        400,
        'META_TEMPLATE_INVALID',
        'Both templateName and languageCode are required',
        'PERMANENT',
      );
    }

    const templatePayload: Record<string, unknown> = {
      name: input.templateName.trim(),
      language: {
        code: input.languageCode.trim(),
      },
    };
    if (input.components && input.components.length > 0) {
      templatePayload['components'] = input.components;
    }

    return this.executeSendPost(input.phoneNumberId, input.accessToken, {
      messaging_product: 'whatsapp',
      to: input.to,
      type: 'template',
      template: templatePayload,
    });
  }

  private async executeSendPost(
    phoneNumberId: string,
    accessToken: string,
    payload: Record<string, unknown>,
  ): Promise<SendTemplateMessageResult> {
    let response: Response;
    try {
      response = await this.fetchFn(
        `${this.baseUrl}/${encodeURIComponent(phoneNumberId)}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
      ) {
        throw new MetaSendError(
          504,
          'META_API_AMBIGUOUS_TIMEOUT',
          'Meta Graph API request timed out after dispatch; delivery state is ambiguous',
          'AMBIGUOUS_TIMEOUT',
        );
      }
      throw new MetaSendError(
        502,
        'META_API_NETWORK_ERROR',
        'Unable to reach Meta Graph API',
        'TRANSIENT',
      );
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new MetaSendError(
        502,
        'META_API_INVALID_RESPONSE',
        'Meta Graph API returned non-JSON body',
        response.status >= 500 ? 'TRANSIENT' : 'PERMANENT',
      );
    }

    if (!response.ok) {
      const metaErr = (body as MetaErrorEnvelope)?.error;
      const providerCode =
        metaErr?.code !== undefined ? String(metaErr.code) : String(response.status);
      const safeMessage = metaErr?.message ?? `Meta Graph API returned HTTP ${response.status}`;
      const rateLimitCodes = new Set([4, 17, 32, 613, 80007, 130429, 131056]);
      const retryAfterHeader = response.headers.get('retry-after');
      const retryAfterSec = retryAfterHeader !== null ? Number(retryAfterHeader) : undefined;

      if (
        response.status === 429 ||
        (metaErr?.code !== undefined && rateLimitCodes.has(metaErr.code))
      ) {
        throw new MetaSendError(
          429,
          'META_RATE_LIMITED',
          safeMessage,
          'RATE_LIMITED',
          providerCode,
          Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
        );
      }

      if (response.status >= 500) {
        throw new MetaSendError(502, 'META_API_TRANSIENT', safeMessage, 'TRANSIENT', providerCode);
      }

      throw new MetaSendError(422, 'META_API_PERMANENT', safeMessage, 'PERMANENT', providerCode);
    }

    const raw = body as { messages?: Array<{ id?: string; message_status?: string }> };
    const messageId = raw.messages?.[0]?.id;
    if (!messageId) {
      throw new MetaSendError(
        502,
        'META_API_INVALID_RESPONSE',
        'Meta messages API response missing messages[0].id',
        'PERMANENT',
      );
    }

    return {
      messageId,
      messageStatus: raw.messages?.[0]?.message_status,
    };
  }

  /**
   * Lists WhatsApp message templates for a WABA using cursor pagination.
   * Handles Meta rate limits and transient 5xx errors with bounded backoff.
   */
  async listMessageTemplates(
    wabaId: string,
    accessToken: string,
    options?: { limit?: number; maxPages?: number; retryDelayMs?: number },
  ): Promise<ListMessageTemplatesResult> {
    if (!wabaId.trim() || !accessToken.trim()) {
      throw new AppError(400, 'META_CONFIG_INVALID', 'wabaId and accessToken are required');
    }

    const limit = Math.min(Math.max(options?.limit ?? 100, 1), 250);
    const maxPages = Math.min(Math.max(options?.maxPages ?? 20, 1), 100);
    const retryDelayMs = options?.retryDelayMs ?? 300;
    const rateLimitCodes = new Set([4, 17, 32, 613, 80007]);

    const templates: MetaTemplateInfo[] = [];
    let afterCursor: string | undefined;
    let pagesFetched = 0;

    while (pagesFetched < maxPages) {
      const params = new URLSearchParams({
        fields: 'id,name,language,category,status,components,quality_score,rejected_reason',
        limit: String(limit),
      });
      if (afterCursor) {
        params.set('after', afterCursor);
      }

      const url = `${this.baseUrl}/${encodeURIComponent(wabaId)}/message_templates?${params.toString()}`;
      type MetaTemplatesPage = {
        data?: Array<{
          id?: string;
          name?: string;
          language?: string;
          category?: string;
          status?: string;
          components?: unknown[];
          quality_score?: unknown;
          rejected_reason?: string;
        }>;
        paging?: {
          cursors?: { after?: string };
          next?: string;
        };
      };
      let pageBody: MetaTemplatesPage | undefined;

      for (let attempt = 0; attempt <= 2; attempt += 1) {
        let response: Response;
        try {
          response = await this.fetchFn(url, {
            method: 'GET',
            headers: { Authorization: `Bearer ${accessToken}` },
            signal: AbortSignal.timeout(this.timeoutMs),
          });
        } catch (error) {
          if (attempt < 2) {
            await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
            continue;
          }
          if (
            error instanceof Error &&
            (error.name === 'TimeoutError' || error.name === 'AbortError')
          ) {
            throw new AppError(504, 'META_API_TIMEOUT', 'Meta Graph API request timed out');
          }
          throw new AppError(502, 'META_API_NETWORK_ERROR', 'Unable to reach Meta Graph API');
        }

        let parsed: unknown;
        try {
          parsed = await response.json();
        } catch {
          throw new AppError(
            502,
            'META_API_INVALID_RESPONSE',
            'Meta Graph API returned non-JSON body',
          );
        }

        if (!response.ok) {
          const metaErr = (parsed as MetaErrorEnvelope)?.error;
          const isRateLimited =
            response.status === 429 ||
            (metaErr?.code !== undefined && rateLimitCodes.has(metaErr.code));
          const isTransient = response.status >= 500 || isRateLimited;

          if (isTransient && attempt < 2) {
            const retryAfterHeader = response.headers.get('retry-after');
            let delayMs = retryDelayMs * (attempt + 1);
            if (retryAfterHeader) {
              const seconds = Number(retryAfterHeader);
              if (Number.isFinite(seconds) && seconds >= 0) {
                if (seconds * 1000 > 10_000) {
                  throw new AppError(
                    429,
                    'META_RATE_LIMITED',
                    `Meta Graph API rate limited (Retry-After ${seconds}s)`,
                  );
                }
                delayMs = Math.max(delayMs, seconds * 1000);
              }
            }
            await new Promise((r) => setTimeout(r, delayMs));
            continue;
          }

          const safeMessage = metaErr?.message ?? `Meta Graph API returned HTTP ${response.status}`;
          if (isRateLimited) {
            throw new AppError(429, 'META_RATE_LIMITED', safeMessage);
          }
          throw new AppError(502, 'META_API_ERROR', safeMessage, [
            {
              code: metaErr?.code !== undefined ? String(metaErr.code) : String(response.status),
              message: safeMessage,
            },
          ]);
        }

        pageBody = parsed as MetaTemplatesPage;
        break;
      }

      if (!pageBody || !Array.isArray(pageBody.data)) {
        throw new AppError(
          502,
          'META_API_INVALID_RESPONSE',
          'Meta templates response missing data array',
        );
      }

      pagesFetched += 1;
      for (const item of pageBody.data) {
        if (!item.name || !item.language) continue;
        templates.push({
          id: item.id ?? `${item.name}:${item.language}`,
          name: item.name,
          language: item.language,
          category: item.category ?? 'UTILITY',
          status: item.status ?? 'PENDING',
          components: Array.isArray(item.components) ? item.components : [],
          qualityScore: item.quality_score,
          rejectedReason: item.rejected_reason,
        });
      }

      const nextCursor = pageBody.paging?.cursors?.after;
      if (!pageBody.paging?.next || !nextCursor || nextCursor === afterCursor) {
        break;
      }
      afterCursor = nextCursor;
    }

    return { templates, pagesFetched };
  }
}
