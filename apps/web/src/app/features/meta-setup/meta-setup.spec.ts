import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { buildEmbeddedSignupLoginOptions, MetaSetupComponent } from './meta-setup.component';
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
});
