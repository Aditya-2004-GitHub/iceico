import type { TemplateSyncResultDto } from '@whatsapp-saas/shared-types';
import type { ApiEnv } from '../../config/env.js';
import type { AppLogger } from '../../common/logger/logger.js';
import { AppError } from '../../common/errors/app-error.js';
import type { MetaGraphClient } from '../meta/meta.client.js';
import { decryptMetaCredential } from '../meta/meta.credentials.js';
import type { TemplatesRepository } from './templates.repository.js';

export class TemplatesService {
  constructor(
    private readonly repository: TemplatesRepository,
    private readonly metaClient: MetaGraphClient,
    private readonly env: ApiEnv,
    private readonly logger?: AppLogger,
  ) {}

  async syncTemplates(
    tenantId: string,
    userId: string,
    wabaId?: string,
    ip?: string,
  ): Promise<TemplateSyncResultDto> {
    const waba = await this.repository.findTrustedWaba(tenantId, userId, wabaId);

    const isDevOrTest = this.env.NODE_ENV === 'development' || this.env.NODE_ENV === 'test';
    const hasTestToken = Boolean(this.env.META_TEST_ACCESS_TOKEN);
    const wabaIdsMatch = Boolean(
      this.env.META_TEST_WABA_ID && this.env.META_TEST_WABA_ID === waba.metaWabaId,
    );
    const devTestOverride =
      isDevOrTest && hasTestToken && wabaIdsMatch ? this.env.META_TEST_ACCESS_TOKEN : null;
    const credentialSource = devTestOverride ? 'dev_test_env_override' : 'db_encrypted_credential';

    this.logger?.info(
      {
        tenantId,
        wabaId: waba.id,
        metaWabaId: waba.metaWabaId,
        metaAppId: this.env.META_APP_ID ?? null,
        nodeEnv: this.env.NODE_ENV,
        overrideEnabled: isDevOrTest && hasTestToken,
        configuredTestWabaId: this.env.META_TEST_WABA_ID ?? null,
        wabaIdsMatch,
        credentialSource,
      },
      'Resolved Meta credential source for template sync',
    );

    const accessToken =
      devTestOverride ??
      decryptMetaCredential(
        waba.credentialRef,
        this.env.META_TOKEN_ENCRYPTION_KEY ?? this.env.ACCESS_TOKEN_SECRET,
        this.env.META_TOKEN_ENCRYPTION_KEY_PREVIOUS,
      );

    if (!accessToken) {
      throw new AppError(
        422,
        'META_CREDENTIAL_UNAVAILABLE',
        'Connected WhatsApp Business Account does not have an active Meta credential; reconnect via Embedded Signup.',
      );
    }

    const syncedAt = new Date();
    let fetched;
    try {
      fetched = await this.metaClient.listMessageTemplates(waba.metaWabaId, accessToken);
    } catch (err) {
      const errObj = err as { statusCode?: number; code?: string; message?: string };
      this.logger?.warn(
        {
          tenantId,
          wabaId: waba.id,
          metaWabaId: waba.metaWabaId,
          metaAppId: this.env.META_APP_ID ?? null,
          credentialSource,
          wabaIdsMatch,
          statusCode: errObj?.statusCode ?? null,
          errorCode: errObj?.code ?? null,
          errorMessage: errObj?.message ?? 'Template sync failed',
        },
        'Meta template sync failed',
      );
      throw err;
    }
    const { createdCount, updatedCount } = await this.repository.upsertSyncedTemplates({
      tenantId,
      userId,
      wabaId: waba.id,
      metaWabaId: waba.metaWabaId,
      templates: fetched.templates,
      syncedAt,
      ip,
    });

    this.logger?.info(
      {
        tenantId,
        wabaId: waba.id,
        metaWabaId: waba.metaWabaId,
        pagesFetched: fetched.pagesFetched,
        fetchedCount: fetched.templates.length,
        createdCount,
        updatedCount,
      },
      'Synchronized WhatsApp message templates from Meta',
    );

    return {
      wabaId: waba.id,
      metaWabaId: waba.metaWabaId,
      pagesFetched: fetched.pagesFetched,
      fetchedCount: fetched.templates.length,
      createdCount,
      updatedCount,
      syncedAt: syncedAt.toISOString(),
    };
  }
}
