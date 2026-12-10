import { PhoneNumberStatus } from '@whatsapp-saas/database';
import type { ApiEnv } from '../../config/env.js';
import type { AppLogger } from '../../common/logger/logger.js';
import { AppError, ValidationError } from '../../common/errors/app-error.js';
import type { MetaGraphClient, MetaPhoneNumberInfo } from './meta.client.js';
import { encryptMetaCredential } from './meta.credentials.js';
import { signOAuthState, verifyOAuthState } from './meta.state.js';
import type { ConnectedWabaDto, MetaRepository } from './meta.repository.js';
import type { EmbeddedSignupCallbackDto, MetaDiagnosticsRequestDto } from './meta.schema.js';

export interface EmbeddedSignupConfigDto {
  configured: boolean;
  mode: 'development';
  appId: string | null;
  configId: string | null;
  graphApiVersion: string;
  embeddedSignupVersion: string;
  redirectUri: string | null;
  credentialEncryptionReady: false;
}

export interface MetaDiagnosticsResultDto {
  mode: 'development';
  graphApiVersion: string;
  tokenValidation: {
    valid: boolean;
    appId?: string;
    type?: string;
    scopes: string[];
    expiresAt?: string;
    userId?: string;
    errorMessage?: string;
  };
  waba: {
    id: string;
    name: string;
    currency?: string;
    timezoneId?: string;
  } | null;
  phoneNumbers: MetaPhoneNumberInfo[];
  checkedPhoneNumber: MetaPhoneNumberInfo | null;
}

function mapPhoneStatus(status?: string): PhoneNumberStatus {
  if (!status) return PhoneNumberStatus.CONNECTED;
  const upper = status.toUpperCase();
  if (upper === 'CONNECTED' || upper === 'ACTIVE' || upper === 'VERIFIED') {
    return PhoneNumberStatus.CONNECTED;
  }
  if (upper === 'FLAGGED' || upper === 'RESTRICTED') {
    return PhoneNumberStatus.FLAGGED;
  }
  if (upper === 'DISCONNECTED') {
    return PhoneNumberStatus.DISCONNECTED;
  }
  return PhoneNumberStatus.PENDING;
}

export class MetaService {
  constructor(
    private readonly repository: MetaRepository,
    private readonly client: MetaGraphClient,
    private readonly env: ApiEnv,
    private readonly logger?: AppLogger,
  ) {}

  getEmbeddedSignupConfig(): EmbeddedSignupConfigDto {
    const appId = this.env.META_APP_ID?.trim() || null;
    const configId =
      this.env.META_EMBEDDED_SIGNUP_CONFIG_ID?.trim() || this.env.META_CONFIG_ID?.trim() || null;
    const configured = Boolean(appId && configId);
    return {
      configured,
      mode: 'development',
      appId,
      configId,
      graphApiVersion: this.env.META_GRAPH_API_VERSION,
      embeddedSignupVersion: this.env.META_EMBEDDED_SIGNUP_VERSION,
      redirectUri: this.env.META_OAUTH_REDIRECT_URI ?? null,
      credentialEncryptionReady: false,
    };
  }

  async createEmbeddedSignupSession(
    tenantId: string,
    userId: string,
    ip?: string,
  ): Promise<{ state: string; expiresInSeconds: number }> {
    const ttlSeconds = 600;
    const state = signOAuthState({
      tenantId,
      userId,
      secret: this.env.ACCESS_TOKEN_SECRET,
      ttlSeconds,
    });

    await this.repository.recordAuditEvent({
      tenantId,
      userId,
      action: 'meta.embedded_signup.initiated',
      resourceType: 'whatsapp_business_account',
      ip,
      metadata: {
        mode: 'development',
        embeddedSignupVersion: this.env.META_EMBEDDED_SIGNUP_VERSION,
      },
    });

    return { state, expiresInSeconds: ttlSeconds };
  }

  async handleEmbeddedSignupCallback(
    tenantId: string,
    userId: string,
    dto: EmbeddedSignupCallbackDto,
    ip?: string,
  ): Promise<{
    status: 'connected' | 'cancelled' | 'error';
    waba?: ConnectedWabaDto;
    message: string;
  }> {
    verifyOAuthState(dto.state, {
      expectedTenantId: tenantId,
      expectedUserId: userId,
      secret: this.env.ACCESS_TOKEN_SECRET,
    });

    if (dto.event === 'CANCEL') {
      await this.repository.recordAuditEvent({
        tenantId,
        userId,
        action: 'meta.embedded_signup.cancelled',
        resourceType: 'whatsapp_business_account',
        ip,
        metadata: { currentStep: dto.currentStep ?? null },
      });
      return {
        status: 'cancelled',
        message: 'WhatsApp Embedded Signup was cancelled before completion.',
      };
    }

    if (dto.event === 'ERROR') {
      await this.repository.recordAuditEvent({
        tenantId,
        userId,
        action: 'meta.embedded_signup.failed',
        resourceType: 'whatsapp_business_account',
        ip,
        metadata: { errorMessage: dto.errorMessage ?? 'Unknown Embedded Signup error' },
      });
      throw new AppError(
        502,
        'META_EMBEDDED_SIGNUP_ERROR',
        dto.errorMessage ?? 'Meta Embedded Signup reported an error',
      );
    }

    if (!dto.code || !dto.wabaId) {
      throw new ValidationError(
        'Embedded Signup FINISH callback requires authorization code and wabaId',
      );
    }

    const tokenResult = await this.client.exchangeCodeForToken(
      dto.code,
      this.env.META_OAUTH_REDIRECT_URI,
    );
    const wabaInfo = await this.client.getWabaInfo(dto.wabaId, tokenResult.accessToken);
    let phones = await this.client.listPhoneNumbers(wabaInfo.id, tokenResult.accessToken);

    if (phones.length === 0 && dto.phoneNumberId) {
      const singlePhone = await this.client.getPhoneNumberInfo(
        dto.phoneNumberId,
        tokenResult.accessToken,
      );
      phones = [singlePhone];
    }

    const connected = await this.repository.connectTenantAssets({
      tenantId,
      userId,
      metaWabaId: wabaInfo.id,
      displayName: wabaInfo.name,
      credentialRef: encryptMetaCredential(
        tokenResult.accessToken,
        this.env.META_TOKEN_ENCRYPTION_KEY ?? this.env.ACCESS_TOKEN_SECRET,
      ),
      metadataJson: {
        mode: 'development',
        graphApiVersion: this.env.META_GRAPH_API_VERSION,
        embeddedSignupVersion: this.env.META_EMBEDDED_SIGNUP_VERSION,
        businessId: dto.businessId ?? null,
        currency: wabaInfo.currency ?? null,
        timezoneId: wabaInfo.timezoneId ?? null,
        tokenStatus: 'VALIDATED_NOT_PERSISTED',
      },
      phoneNumbers: phones.map((pn) => ({
        metaPhoneNumberId: pn.id,
        displayPhoneNumber: pn.displayPhoneNumber,
        qualityRating: pn.qualityRating,
        status: mapPhoneStatus(pn.status),
      })),
      ip,
    });

    this.logger?.info(
      { tenantId, metaWabaId: wabaInfo.id, phoneCount: connected.phoneNumbers.length },
      'Connected Meta WABA via Embedded Signup spike',
    );

    return {
      status: 'connected',
      waba: connected,
      message: 'WhatsApp Business Account connected in development mode.',
    };
  }

  async listConnectedAssets(tenantId: string, userId: string): Promise<ConnectedWabaDto[]> {
    return this.repository.listConnectedAssets(tenantId, userId);
  }

  async disconnectWaba(
    tenantId: string,
    userId: string,
    wabaId: string,
    ip?: string,
  ): Promise<{ disconnected: true; wabaId: string }> {
    return this.repository.disconnectWaba(tenantId, userId, wabaId, ip);
  }

  async runPlatformAdminDiagnostics(
    dto: MetaDiagnosticsRequestDto,
  ): Promise<MetaDiagnosticsResultDto> {
    const accessToken = dto.accessToken ?? this.env.META_TEST_ACCESS_TOKEN;
    const wabaId = dto.wabaId ?? this.env.META_TEST_WABA_ID;
    const phoneNumberId = dto.phoneNumberId ?? this.env.META_TEST_PHONE_NUMBER_ID;

    if (!accessToken) {
      throw new ValidationError(
        'Provide an accessToken or configure META_TEST_ACCESS_TOKEN for Cloud API diagnostics',
      );
    }

    const tokenValidation = await this.client.validateAccessToken(accessToken);
    let waba: MetaDiagnosticsResultDto['waba'] = null;
    let phoneNumbers: MetaPhoneNumberInfo[] = [];
    let checkedPhoneNumber: MetaPhoneNumberInfo | null = null;

    if (tokenValidation.valid && wabaId) {
      const wabaInfo = await this.client.getWabaInfo(wabaId, accessToken);
      waba = {
        id: wabaInfo.id,
        name: wabaInfo.name,
        currency: wabaInfo.currency,
        timezoneId: wabaInfo.timezoneId,
      };
      phoneNumbers = await this.client.listPhoneNumbers(wabaId, accessToken);
    }

    if (tokenValidation.valid && phoneNumberId) {
      checkedPhoneNumber = await this.client.getPhoneNumberInfo(phoneNumberId, accessToken);
    }

    return {
      mode: 'development',
      graphApiVersion: this.env.META_GRAPH_API_VERSION,
      tokenValidation,
      waba,
      phoneNumbers,
      checkedPhoneNumber,
    };
  }
}
