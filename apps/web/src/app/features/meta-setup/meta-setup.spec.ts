import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import {
  buildEmbeddedSignupLoginOptions,
  extractAccountIdentifier,
  isTrustedFacebookOrigin,
  MetaSetupComponent,
} from './meta-setup.component';
import { environment } from '../../../environments/environment';

describe('MetaSetupComponent', () => {
  let httpMock: HttpTestingController;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [MetaSetupComponent],
      providers: [provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    delete window.FB;
    delete window.fbAsyncInit;
    document.getElementById('facebook-jssdk')?.remove();
    httpMock.verify();
  });

  it('displays development-mode status, connected WABA/phone info, and safe token status', () => {
    const fixture = TestBed.createComponent(MetaSetupComponent);
    fixture.detectChanges();

    const cfgReq = httpMock.expectOne(`${environment.apiBaseUrl}/meta/embedded-signup/config`);
    cfgReq.flush({
      success: true,
      data: {
        configured: true,
        mode: 'development',
        appId: '999888777',
        configId: '111222333',
        graphApiVersion: 'v26.0',
        embeddedSignupVersion: 'v4',
        redirectUri: 'http://localhost:4200/meta-setup',
        credentialEncryptionReady: false,
      },
    });

    const assetsReq = httpMock.expectOne(`${environment.apiBaseUrl}/meta/assets`);
    assetsReq.flush({
      success: true,
      data: {
        assets: [
          {
            id: 'waba-db-1',
            metaWabaId: '100200300',
            displayName: 'Test Sandbox WABA',
            status: 'ACTIVE',
            tokenStatus: 'VALIDATED_NOT_PERSISTED',
            hasCredentialRef: true,
            phoneNumbers: [
              {
                id: 'pn-db-1',
                metaPhoneNumberId: '400500600',
                displayPhoneNumber: '+1 555-0142',
                qualityRating: 'GREEN',
                status: 'ACTIVE',
              },
            ],
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      },
    });
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Development / Testing Mode');
    expect(text).toContain('v26.0');
    expect(text).toContain('Test Sandbox WABA');
    expect(text).toContain('+1 555-0142');
    expect(text).toContain('VALIDATED_NOT_PERSISTED');
  });

  it('ignores untrusted postMessage origins and handles trusted WA_EMBEDDED_SIGNUP events', () => {
    const fixture = TestBed.createComponent(MetaSetupComponent);
    fixture.detectChanges();

    httpMock.expectOne(`${environment.apiBaseUrl}/meta/embedded-signup/config`).flush({
      success: true,
      data: {
        configured: false,
        mode: 'development',
        appId: null,
        configId: null,
        graphApiVersion: 'v26.0',
        embeddedSignupVersion: 'v4',
        redirectUri: null,
        credentialEncryptionReady: false,
      },
    });
    httpMock.expectOne(`${environment.apiBaseUrl}/meta/assets`).flush({
      success: true,
      data: { assets: [] },
    });
    fixture.detectChanges();

    const comp = fixture.componentInstance;
    comp.handleWindowMessage(
      new MessageEvent('message', {
        origin: 'https://evil.example.com',
        data: JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'FINISH',
          data: { waba_id: 'evil', phone_number_id: 'evil' },
        }),
      }),
    );
    expect(comp.signupStatus()).toBe('Idle');

    comp.handleWindowMessage(
      new MessageEvent('message', {
        origin: 'https://www.facebook.com',
        data: JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'CANCEL',
          data: { current_step: 'PHONE_NUMBER' },
        }),
      }),
    );
    expect(comp.signupStatus()).toBe('Cancelled');

    comp.handleWindowMessage(
      new MessageEvent('message', {
        origin: 'https://web.facebook.com',
        data: JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'FINISH',
          data: { waba_id: 'waba-1', phone_number_id: 'pn-1' },
        }),
      }),
    );
    expect(comp.signupStatus()).toBe('Asset details received from Meta');

    comp.handleWindowMessage(
      new MessageEvent('message', {
        origin: 'https://www.facebook.com',
        data: JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'ERROR',
          data: { error_message: 'Authorization failed' },
        }),
      }),
    );
    expect(comp.signupStatus()).toBe('Error');
    expect(comp.errorMessage()).toBe('Authorization failed');
  });

  it('builds standard Embedded Signup v4 FB.login options without legacy v2/v3 fields', () => {
    const options = buildEmbeddedSignupLoginOptions('test-config-id');
    expect(options).toEqual({
      config_id: 'test-config-id',
      response_type: 'code',
      override_default_response_type: true,
      extras: {
        setup: {},
      },
    });
    const extras = options['extras'] as Record<string, unknown>;
    expect(extras['sessionInfoVersion']).toBeUndefined();
    expect(extras['feature']).toBeUndefined();
  });

  it('requires Meta SDK to be ready before enabling connect and passes config_id to FB.login', async () => {
    const initSpy = vi.fn();
    const loginSpy = vi.fn();
    window.FB = {
      init: initSpy,
      login: loginSpy,
    };

    const fixture = TestBed.createComponent(MetaSetupComponent);
    fixture.detectChanges();

    httpMock.expectOne(`${environment.apiBaseUrl}/meta/embedded-signup/config`).flush({
      success: true,
      data: {
        configured: true,
        mode: 'development',
        appId: 'app-id-123',
        configId: 'cfg-id-456',
        graphApiVersion: 'v27.0',
        embeddedSignupVersion: 'v4',
        redirectUri: 'http://localhost:4200/meta-setup',
        credentialEncryptionReady: false,
      },
    });
    httpMock.expectOne(`${environment.apiBaseUrl}/meta/assets`).flush({
      success: true,
      data: { assets: [] },
    });
    fixture.detectChanges();

    expect(fixture.componentInstance.sdkReady()).toBe(true);
    const connectBtn = fixture.nativeElement.querySelector(
      'button.btn-success',
    ) as HTMLButtonElement;
    expect(connectBtn.disabled).toBe(false);

    connectBtn.click();
    const sessionReq = httpMock.expectOne(`${environment.apiBaseUrl}/meta/embedded-signup/session`);
    sessionReq.flush({
      success: true,
      data: { state: 'signed-state-token', expiresInSeconds: 600 },
    });

    await Promise.resolve();
    await Promise.resolve();

    expect(initSpy).toHaveBeenCalledWith({
      appId: 'app-id-123',
      cookie: true,
      xfbml: true,
      version: 'v27.0',
    });
    expect(loginSpy).toHaveBeenCalledTimes(1);
    expect(loginSpy.mock.calls[0]?.[1]).toEqual({
      config_id: 'cfg-id-456',
      response_type: 'code',
      override_default_response_type: true,
      extras: { setup: {} },
    });
  });

  it('disables connect button while Meta SDK is not loaded', () => {
    delete window.FB;
    const fixture = TestBed.createComponent(MetaSetupComponent);
    fixture.detectChanges();

    httpMock.expectOne(`${environment.apiBaseUrl}/meta/embedded-signup/config`).flush({
      success: true,
      data: {
        configured: true,
        mode: 'development',
        appId: 'app-id-123',
        configId: 'cfg-id-456',
        graphApiVersion: 'v27.0',
        embeddedSignupVersion: 'v4',
        redirectUri: 'http://localhost:4200/meta-setup',
        credentialEncryptionReady: false,
      },
    });
    httpMock.expectOne(`${environment.apiBaseUrl}/meta/assets`).flush({
      success: true,
      data: { assets: [] },
    });
    fixture.detectChanges();

    expect(fixture.componentInstance.sdkReady()).toBe(false);
    const connectBtn = fixture.nativeElement.querySelector(
      'button.btn-success',
    ) as HTMLButtonElement;
    expect(connectBtn.disabled).toBe(true);
  });

  it('displays a clear error and never launches FB.login when configuration ID is missing', () => {
    const loginSpy = vi.fn();
    window.FB = {
      init: vi.fn(),
      login: loginSpy,
    };

    const fixture = TestBed.createComponent(MetaSetupComponent);
    fixture.detectChanges();

    httpMock.expectOne(`${environment.apiBaseUrl}/meta/embedded-signup/config`).flush({
      success: true,
      data: {
        configured: false,
        mode: 'development',
        appId: 'app-id-123',
        configId: null,
        graphApiVersion: 'v27.0',
        embeddedSignupVersion: 'v4',
        redirectUri: null,
        credentialEncryptionReady: false,
      },
    });
    httpMock.expectOne(`${environment.apiBaseUrl}/meta/assets`).flush({
      success: true,
      data: { assets: [] },
    });
    fixture.detectChanges();

    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('WhatsApp Embedded Signup Configuration ID is missing');
    expect(text).toContain('META_EMBEDDED_SIGNUP_CONFIG_ID');

    fixture.componentInstance.connectWhatsApp();
    fixture.detectChanges();

    expect(fixture.componentInstance.signupStatus()).toBe('Configuration Missing');
    expect(fixture.componentInstance.errorMessage()).toContain(
      'WhatsApp Embedded Signup Configuration ID is missing',
    );
    httpMock.expectNone(`${environment.apiBaseUrl}/meta/embedded-signup/session`);
    expect(loginSpy).not.toHaveBeenCalled();
  });

  function setupConfiguredComponent(loginImpl: NonNullable<Window['FB']>['login']) {
    window.FB = {
      init: vi.fn(),
      login: loginImpl,
    };

    const fixture = TestBed.createComponent(MetaSetupComponent);
    fixture.detectChanges();

    httpMock.expectOne(`${environment.apiBaseUrl}/meta/embedded-signup/config`).flush({
      success: true,
      data: {
        configured: true,
        mode: 'development',
        appId: 'app-id-123',
        configId: 'cfg-id-456',
        graphApiVersion: 'v27.0',
        embeddedSignupVersion: 'v4',
        redirectUri: 'http://localhost:4200/meta-setup',
        credentialEncryptionReady: false,
      },
    });
    httpMock.expectOne(`${environment.apiBaseUrl}/meta/assets`).flush({
      success: true,
      data: { assets: [] },
    });
    fixture.detectChanges();
    return fixture;
  }

  async function startSignupSession(
    fixture: ReturnType<typeof setupConfiguredComponent>,
    state = 'signed-state-token-1234567890',
  ) {
    fixture.componentInstance.connectWhatsApp();
    httpMock.expectOne(`${environment.apiBaseUrl}/meta/embedded-signup/session`).flush({
      success: true,
      data: { state, expiresInSeconds: 600 },
    });
    await Promise.resolve();
    await Promise.resolve();
  }

  it('coordinates callback when authorization code arrives before FINISH and prevents duplicate FINISH calls', async () => {
    let loginCallback: ((res: { authResponse?: { code?: string } }) => void) | undefined;
    const fixture = setupConfiguredComponent((cb) => {
      loginCallback = cb;
    });

    await startSignupSession(fixture, 'state-code-first-1234567890');
    expect(loginCallback).toBeDefined();

    // 1. Authorization code arrives first -> must NOT call callback yet
    loginCallback!({ authResponse: { code: 'oauth-code-abc' } });
    httpMock.expectNone(`${environment.apiBaseUrl}/meta/embedded-signup/callback`);
    expect(fixture.componentInstance.connecting()).toBe(true);

    // Invalid origin and invalid JSON are ignored
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://evil.example.com',
        data: JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'FINISH',
          data: { waba_id: 'evil-waba', phone_number_id: 'evil-pn' },
        }),
      }),
    );
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://www.facebook.com',
        data: '{not-valid-json',
      }),
    );
    httpMock.expectNone(`${environment.apiBaseUrl}/meta/embedded-signup/callback`);

    // 2. FINISH message arrives -> backend called exactly once with both values
    const finishPayload = JSON.stringify({
      type: 'WA_EMBEDDED_SIGNUP',
      event: 'FINISH',
      data: {
        waba_id: 'waba-999',
        phone_number_id: 'pn-888',
        business_id: 'biz-777',
      },
    });
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://www.facebook.com',
        data: finishPayload,
      }),
    );

    const callbackReq = httpMock.expectOne(
      `${environment.apiBaseUrl}/meta/embedded-signup/callback`,
    );
    expect(callbackReq.request.body).toEqual({
      state: 'state-code-first-1234567890',
      event: 'FINISH',
      code: 'oauth-code-abc',
      wabaId: 'waba-999',
      phoneNumberId: 'pn-888',
      businessId: 'biz-777',
    });

    // Duplicate FINISH event must not trigger another session or callback
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://www.facebook.com',
        data: finishPayload,
      }),
    );
    httpMock.expectNone(`${environment.apiBaseUrl}/meta/embedded-signup/session`);
    httpMock.expectNone(`${environment.apiBaseUrl}/meta/embedded-signup/callback`);

    callbackReq.flush({
      success: true,
      data: { status: 'connected', message: 'Connected successfully.' },
    });
    httpMock.expectOne(`${environment.apiBaseUrl}/meta/embedded-signup/config`).flush({
      success: true,
      data: {
        configured: true,
        mode: 'development',
        appId: 'app-id-123',
        configId: 'cfg-id-456',
        graphApiVersion: 'v27.0',
        embeddedSignupVersion: 'v4',
        redirectUri: 'http://localhost:4200/meta-setup',
        credentialEncryptionReady: false,
      },
    });
    httpMock.expectOne(`${environment.apiBaseUrl}/meta/assets`).flush({
      success: true,
      data: { assets: [] },
    });
    expect(fixture.componentInstance.signupStatus()).toBe('Connected');
    expect(fixture.componentInstance.connecting()).toBe(false);
  });

  it('coordinates callback when FINISH arrives before authorization code', async () => {
    let loginCallback: ((res: { authResponse?: { code?: string } }) => void) | undefined;
    const fixture = setupConfiguredComponent((cb) => {
      loginCallback = cb;
    });

    await startSignupSession(fixture, 'state-finish-first-1234567890');

    // FINISH arrives first -> must wait for authorization code
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://web.facebook.com',
        data: JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'FINISH',
          data: { waba_id: 'waba-111', phone_number_id: 'pn-222' },
        }),
      }),
    );
    httpMock.expectNone(`${environment.apiBaseUrl}/meta/embedded-signup/callback`);
    expect(fixture.componentInstance.signupStatus()).toBe('Asset details received from Meta');

    // Authorization code arrives second -> backend called once with both
    loginCallback!({ authResponse: { code: 'oauth-code-xyz' } });
    const callbackReq = httpMock.expectOne(
      `${environment.apiBaseUrl}/meta/embedded-signup/callback`,
    );
    expect(callbackReq.request.body).toEqual({
      state: 'state-finish-first-1234567890',
      event: 'FINISH',
      code: 'oauth-code-xyz',
      wabaId: 'waba-111',
      phoneNumberId: 'pn-222',
      businessId: undefined,
    });
    callbackReq.flush({
      success: true,
      data: { status: 'connected', message: 'Connected.' },
    });
    httpMock.expectOne(`${environment.apiBaseUrl}/meta/embedded-signup/config`).flush({
      success: true,
      data: {
        configured: true,
        mode: 'development',
        appId: 'app-id-123',
        configId: 'cfg-id-456',
        graphApiVersion: 'v27.0',
        embeddedSignupVersion: 'v4',
        redirectUri: null,
        credentialEncryptionReady: false,
      },
    });
    httpMock.expectOne(`${environment.apiBaseUrl}/meta/assets`).flush({
      success: true,
      data: { assets: [] },
    });
  });

  it('handles popup close / missing authorization code, CANCEL, ERROR, missing wabaId, and resets state on new attempt', async () => {
    let loginCallback: ((res: { authResponse?: { code?: string } }) => void) | undefined;
    const fixture = setupConfiguredComponent((cb) => {
      loginCallback = cb;
    });

    // 1. User closes popup (missing code)
    await startSignupSession(fixture, 'state-attempt-1-1234567890');
    loginCallback!({});
    httpMock.expectNone(`${environment.apiBaseUrl}/meta/embedded-signup/callback`);
    expect(fixture.componentInstance.connecting()).toBe(false);
    expect(fixture.componentInstance.signupStatus()).toBe('Cancelled');

    // 2. FINISH with missing waba_id -> error, no backend call
    await startSignupSession(fixture, 'state-attempt-2-1234567890');
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://www.facebook.com',
        data: JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'FINISH',
          data: { phone_number_id: 'pn-only' },
        }),
      }),
    );
    httpMock.expectNone(`${environment.apiBaseUrl}/meta/embedded-signup/callback`);
    expect(fixture.componentInstance.connecting()).toBe(false);
    expect(fixture.componentInstance.signupStatus()).toBe('Error');
    expect(fixture.componentInstance.errorMessage()).toContain('wabaId');

    // 3. CANCEL event after receiving code? No, CANCEL before completion cancels cleanly
    await startSignupSession(fixture, 'state-attempt-3-1234567890');
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://www.facebook.com',
        data: JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'CANCEL',
          data: { current_step: 'PHONE_NUMBER' },
        }),
      }),
    );
    expect(fixture.componentInstance.connecting()).toBe(false);
    expect(fixture.componentInstance.signupStatus()).toBe('Cancelled');

    // 4. ERROR event
    await startSignupSession(fixture, 'state-attempt-4-1234567890');
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://www.facebook.com',
        data: JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'ERROR',
          data: { error_message: 'Meta flow failed' },
        }),
      }),
    );
    expect(fixture.componentInstance.connecting()).toBe(false);
    expect(fixture.componentInstance.signupStatus()).toBe('Error');
    expect(fixture.componentInstance.errorMessage()).toBe('Meta flow failed');

    // 5. Partial FINISH followed by new attempt resets old wabaId
    await startSignupSession(fixture, 'state-attempt-5-1234567890');
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://www.facebook.com',
        data: JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'FINISH',
          data: { waba_id: 'stale-waba-id', phone_number_id: 'stale-pn-id' },
        }),
      }),
    );
    // Abandon attempt 5 by cancelling popup, then start attempt 6
    loginCallback!({});
    await startSignupSession(fixture, 'state-attempt-6-1234567890');
    // Delivering code alone in attempt 6 must NOT reuse stale-waba-id from attempt 5
    loginCallback!({ authResponse: { code: 'fresh-code-6' } });
    httpMock.expectNone(`${environment.apiBaseUrl}/meta/embedded-signup/callback`);
    expect(fixture.componentInstance.signupStatus()).toBe(
      'Authorization received, waiting for WhatsApp details...',
    );

    // Clean up attempt 6
    loginCallback!({});
  });

  it('supports FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING with messaging_account_ids from business.facebook.com', async () => {
    let loginCallback: ((res: { authResponse?: { code?: string } }) => void) | undefined;
    const fixture = setupConfiguredComponent((cb) => {
      loginCallback = cb;
    });

    await startSignupSession(fixture, 'state-biz-app-1234567890');
    loginCallback!({ authResponse: { code: 'secret-auth-code-xyz' } });

    // Unsupported WA_EMBEDDED_SIGNUP event is ignored
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://business.facebook.com',
        data: JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'STEP_PROGRESS',
          data: { current_step: 'PHONE_NUMBER' },
        }),
      }),
    );
    httpMock.expectNone(`${environment.apiBaseUrl}/meta/embedded-signup/callback`);

    // FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING with messaging_account_ids
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://business.facebook.com',
        data: JSON.stringify({
          type: 'WA_EMBEDDED_SIGNUP',
          event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
          data: {
            messaging_account_ids: ['1507095021560735'],
            phone_number_id: '1569742542889798',
          },
        }),
      }),
    );

    const callbackReq = httpMock.expectOne(
      `${environment.apiBaseUrl}/meta/embedded-signup/callback`,
    );
    expect(callbackReq.request.body).toEqual({
      state: 'state-biz-app-1234567890',
      event: 'FINISH',
      code: 'secret-auth-code-xyz',
      wabaId: '1507095021560735',
      phoneNumberId: '1569742542889798',
      businessId: undefined,
    });
    callbackReq.flush({
      success: true,
      data: { status: 'connected', message: 'Connected.' },
    });
    httpMock.expectOne(`${environment.apiBaseUrl}/meta/embedded-signup/config`).flush({
      success: true,
      data: {
        configured: true,
        mode: 'development',
        appId: 'app-id-123',
        configId: 'cfg-id-456',
        graphApiVersion: 'v27.0',
        embeddedSignupVersion: 'v4',
        redirectUri: null,
        credentialEncryptionReady: false,
      },
    });
    httpMock.expectOne(`${environment.apiBaseUrl}/meta/assets`).flush({
      success: true,
      data: { assets: [] },
    });

    // Safe diagnostics never expose the authorization code
    const serializedDiagnostics = JSON.stringify(fixture.componentInstance.signupDiagnostics());
    expect(serializedDiagnostics).not.toContain('secret-auth-code-xyz');
    expect(serializedDiagnostics).toContain('FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING');
    expect(serializedDiagnostics).toContain('messaging_account_ids');
  });

  it('validates trusted Facebook origins, avoids treating business_id as wabaId, and times out cleanly without restarting on unrelated messages', async () => {
    expect(isTrustedFacebookOrigin('https://www.facebook.com')).toBe(true);
    expect(isTrustedFacebookOrigin('https://web.facebook.com')).toBe(true);
    expect(isTrustedFacebookOrigin('https://business.facebook.com')).toBe(true);
    expect(isTrustedFacebookOrigin('https://facebook.com')).toBe(true);
    expect(isTrustedFacebookOrigin('http://www.facebook.com')).toBe(false);
    expect(isTrustedFacebookOrigin('https://evilfacebook.com')).toBe(false);
    expect(isTrustedFacebookOrigin('https://facebook.com.evil.com')).toBe(false);

    expect(extractAccountIdentifier({ business_id: 'biz-only-123' })).toEqual({});
    expect(extractAccountIdentifier({ messaging_account_ids: ['waba-coex-1'] })).toEqual({
      wabaId: 'waba-coex-1',
      source: 'messaging_account_ids',
    });

    vi.useFakeTimers();
    try {
      let loginCallback: ((res: { authResponse?: { code?: string } }) => void) | undefined;
      const fixture = setupConfiguredComponent((cb) => {
        loginCallback = cb;
      });

      await startSignupSession(fixture, 'state-timeout-1234567890');
      loginCallback!({ authResponse: { code: 'code-without-finish' } });

      vi.advanceTimersByTime(10_000);
      // Unrelated message must NOT restart the 15s timer
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'https://www.facebook.com',
          data: JSON.stringify({ type: 'OTHER_SDK_EVENT', event: 'PING' }),
        }),
      );
      vi.advanceTimersByTime(5_000);

      expect(fixture.componentInstance.connecting()).toBe(false);
      expect(fixture.componentInstance.signupStatus()).toBe('Error');
      expect(fixture.componentInstance.errorMessage()).toContain(
        'Timed out waiting for Meta WhatsApp Business Account ID',
      );
      httpMock.expectNone(`${environment.apiBaseUrl}/meta/embedded-signup/callback`);
    } finally {
      vi.useRealTimers();
    }
  });
});
