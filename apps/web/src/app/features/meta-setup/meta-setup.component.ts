import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, isDevMode, OnDestroy, OnInit, signal } from '@angular/core';
import {
  type ConnectedWaba,
  type EmbeddedSignupConfig,
  MetaSetupService,
} from './meta-setup.service';

interface FacebookSdk {
  init: (params: Record<string, unknown>) => void;
  login: (
    cb: (res: { authResponse?: { code?: string } }) => void,
    options: Record<string, unknown>,
  ) => void;
}

declare global {
  interface Window {
    FB?: FacebookSdk;
    fbAsyncInit?: () => void;
  }
}

const EMBEDDED_SIGNUP_FINISH_EVENTS = new Set([
  'FINISH',
  'FINISH_ONLY_WABA',
  'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
]);
const SIGNUP_PARTIAL_TIMEOUT_MS = 15_000;

export interface SignupDiagnosticEntry {
  timestamp: string;
  source: 'window_message' | 'fb_login' | 'coordinator';
  origin: string | null;
  trustedOrigin: boolean | null;
  eventType: string | null;
  eventName: string | null;
  dataKeys: string[];
  hasAuthCode: boolean;
  hasWabaId: boolean;
  finishReceived: boolean;
  attemptActive: boolean;
  note: string;
}

export function isTrustedFacebookOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'facebook.com' || parsed.hostname.endsWith('.facebook.com'))
    );
  } catch {
    return false;
  }
}

export function extractAccountIdentifier(data: Record<string, unknown>): {
  wabaId?: string;
  source?: 'waba_id' | 'messaging_account_ids';
} {
  const directWabaId = typeof data['waba_id'] === 'string' ? data['waba_id'].trim() : '';
  if (directWabaId) {
    return { wabaId: directWabaId, source: 'waba_id' };
  }

  const messagingAccountIds = data['messaging_account_ids'];
  if (Array.isArray(messagingAccountIds)) {
    for (const item of messagingAccountIds) {
      if (typeof item === 'string' && item.trim().length > 0) {
        return { wabaId: item.trim(), source: 'messaging_account_ids' };
      }
    }
  }

  return {};
}

interface SignupAttempt {
  id: number;
  state: string;
  code?: string;
  wabaId?: string;
  phoneNumberId?: string;
  businessId?: string;
  submitted: boolean;
  settled: boolean;
  timeoutId: ReturnType<typeof setTimeout> | null;
}

export function buildEmbeddedSignupLoginOptions(configId: string): Record<string, unknown> {
  return {
    config_id: configId,
    response_type: 'code',
    override_default_response_type: true,
    extras: {
      setup: {},
    },
  };
}

@Component({
  selector: 'app-meta-setup',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-4">
      <div>
        <h1 class="h3 mb-1">
          <i class="fa-brands fa-whatsapp text-success me-2"></i>
          WhatsApp Business Setup
        </h1>
        <p class="text-muted mb-0">
          Connect your WhatsApp Business Account to start sending and receiving messages.
        </p>
      </div>
      <span class="badge text-bg-warning text-uppercase">
        <i class="fa-solid fa-flask me-1"></i>
        Development / Testing Mode
      </span>
    </div>

    @if (loading()) {
      <div class="text-center py-5">
        <div class="spinner-border text-success" role="status"></div>
        <p class="text-muted small mt-2">Loading WhatsApp connection status...</p>
      </div>
    } @else if (errorMessage()) {
      <div
        class="alert alert-danger d-flex justify-content-between align-items-center"
        role="alert"
      >
        <span><i class="fa-solid fa-circle-exclamation me-2"></i>{{ errorMessage() }}</span>
        <button type="button" class="btn btn-outline-danger btn-sm" (click)="loadAll()">
          Try Again
        </button>
      </div>
    } @else {
      @if (diagnosticMessage()) {
        <div class="alert alert-info py-2 small" role="status">
          <i class="fa-solid fa-circle-info me-2"></i>{{ diagnosticMessage() }}
        </div>
      }

      <div class="row g-3 mb-4">
        <div class="col-lg-6">
          <div class="card border-0 shadow-sm h-100">
            <div class="card-header bg-white fw-semibold">WhatsApp Connection Settings</div>
            <div class="card-body small">
              @if (config(); as cfg) {
                <dl class="row mb-3">
                  <dt class="col-sm-5 text-muted">Connection Status</dt>
                  <dd class="col-sm-7">
                    <span
                      class="badge"
                      [class.text-bg-success]="cfg.configured"
                      [class.text-bg-secondary]="!cfg.configured"
                    >
                      {{ cfg.configured ? 'Ready' : 'Not Set Up' }}
                    </span>
                  </dd>
                  <dt class="col-sm-5 text-muted">Graph API Version</dt>
                  <dd class="col-sm-7">
                    <code>{{ cfg.graphApiVersion }}</code>
                  </dd>
                  <dt class="col-sm-5 text-muted">Embedded Signup</dt>
                  <dd class="col-sm-7">
                    <code>{{ cfg.embeddedSignupVersion }}</code>
                  </dd>
                  <dt class="col-sm-5 text-muted">Embedded Signup Status</dt>
                  <dd class="col-sm-7">{{ signupStatus() }}</dd>
                </dl>

                <button
                  type="button"
                  class="btn btn-success btn-sm"
                  [disabled]="
                    !cfg.configured || !cfg.configId?.trim() || !sdkReady() || connecting()
                  "
                  (click)="connectWhatsApp()"
                >
                  @if (connecting()) {
                    <span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>
                    Connecting...
                  } @else if (sdkLoading()) {
                    <span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>
                    Loading Meta SDK...
                  } @else {
                    <i class="fa-solid fa-link me-2"></i>
                    Connect WhatsApp Account
                  }
                </button>

                @if (!cfg.configId?.trim()) {
                  <div class="alert alert-danger py-2 small mt-2 mb-0" role="alert">
                    <i class="fa-solid fa-circle-exclamation me-2"></i>
                    WhatsApp Embedded Signup Configuration ID is missing. Configure
                    <code>META_EMBEDDED_SIGNUP_CONFIG_ID</code> on the API server before connecting.
                  </div>
                } @else if (!cfg.configured) {
                  <p class="text-muted mt-2 mb-0">
                    Configure <code>META_APP_ID</code> and
                    <code>META_EMBEDDED_SIGNUP_CONFIG_ID</code> on the API server to enable Embedded
                    Signup.
                  </p>
                } @else if (sdkError()) {
                  <div
                    class="alert alert-danger py-2 small mt-2 mb-0 d-flex justify-content-between align-items-center gap-2"
                    role="alert"
                  >
                    <span><i class="fa-solid fa-circle-exclamation me-2"></i>{{ sdkError() }}</span>
                    <button
                      type="button"
                      class="btn btn-outline-danger btn-sm"
                      (click)="retrySdkLoad()"
                    >
                      Retry SDK Load
                    </button>
                  </div>
                }
              }
            </div>
          </div>
        </div>

        <div class="col-lg-6">
          <div class="card border-0 shadow-sm h-100">
            <div class="card-header bg-white fw-semibold">Token & Security Boundary</div>
            <div class="card-body small">
              <p class="mb-2">
                OAuth code exchange and token validation execute strictly on the backend server. App
                Secrets and access tokens are never exposed to the browser.
              </p>
              <div class="text-muted">
                Credential Encryption Ready:
                <strong>{{
                  config()?.credentialEncryptionReady ? 'Yes' : 'Pending Phase 6 KMS'
                }}</strong>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="card border-0 shadow-sm">
        <div class="card-header bg-white fw-semibold">Connected WhatsApp Assets</div>
        @if (assets().length === 0) {
          <div class="card-body text-center text-muted py-4">
            No WhatsApp Business Accounts connected to this workspace yet.
          </div>
        } @else {
          <div class="card-body">
            @for (waba of assets(); track waba.id) {
              <div class="border rounded p-3 mb-3">
                <div class="d-flex justify-content-between align-items-start flex-wrap gap-2 mb-2">
                  <div>
                    <h2 class="h6 fw-bold mb-1">{{ waba.displayName }}</h2>
                    <div class="small text-muted">
                      WABA ID: <code>{{ waba.metaWabaId }}</code> | Token Status:
                      <span class="badge text-bg-info">{{ waba.tokenStatus }}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    class="btn btn-outline-danger btn-sm"
                    (click)="disconnect(waba.id)"
                  >
                    Disconnect
                  </button>
                </div>

                @if (waba.phoneNumbers.length === 0) {
                  <div class="small text-muted">No phone numbers discovered for this WABA.</div>
                } @else {
                  <ul class="list-group list-group-flush small">
                    @for (pn of waba.phoneNumbers; track pn.id) {
                      <li class="list-group-item px-0 d-flex justify-content-between">
                        <span>
                          <strong>{{ pn.displayPhoneNumber }}</strong>
                          (<code>{{ pn.metaPhoneNumberId }}</code
                          >)
                        </span>
                        <span class="badge text-bg-success">
                          {{ pn.status }} / {{ pn.qualityRating ?? 'N/A' }}
                        </span>
                      </li>
                    }
                  </ul>
                }
              </div>
            }
          </div>
        }
      </div>

      @if (showDevDiagnostics && signupDiagnostics().length > 0) {
        <div class="card border-0 shadow-sm mt-4">
          <div class="card-header bg-white fw-semibold small">
            Embedded Signup Diagnostics (Dev Only)
          </div>
          <div class="card-body p-2">
            <ul class="list-group list-group-flush small font-monospace">
              @for (entry of signupDiagnostics(); track $index) {
                <li class="list-group-item px-2 py-1">
                  <strong>[{{ entry.source }}]</strong> {{ entry.note }} | origin={{
                    entry.origin ?? 'n/a'
                  }}
                  (trusted={{ entry.trustedOrigin ?? 'n/a' }}) | type={{
                    entry.eventType ?? 'n/a'
                  }}
                  | event={{ entry.eventName ?? 'n/a' }} | keys=[{{ entry.dataKeys.join(', ') }}] |
                  code={{ entry.hasAuthCode }} | wabaId={{ entry.hasWabaId }} | finish={{
                    entry.finishReceived
                  }}
                  | active={{ entry.attemptActive }}
                </li>
              }
            </ul>
          </div>
        </div>
      }
    }
  `,
})
export class MetaSetupComponent implements OnInit, OnDestroy {
  private readonly service = inject(MetaSetupService);

  readonly loading = signal(true);
  readonly errorMessage = signal<string | null>(null);
  readonly diagnosticMessage = signal<string | null>(null);
  readonly config = signal<EmbeddedSignupConfig | null>(null);
  readonly assets = signal<ConnectedWaba[]>([]);
  readonly connecting = signal(false);
  readonly sdkReady = signal(false);
  readonly sdkLoading = signal(false);
  readonly sdkError = signal<string | null>(null);
  readonly signupStatus = signal<string>('Idle');
  readonly signupDiagnostics = signal<SignupDiagnosticEntry[]>([]);
  readonly showDevDiagnostics = isDevMode();

  private activeOAuthState: string | null = null;
  private pendingWabaId: string | undefined;
  private pendingPhoneNumberId: string | undefined;
  private currentAttempt: SignupAttempt | null = null;
  private nextAttemptId = 0;
  private messageListenerAttached = false;
  private sdkLoadPromise: Promise<void> | null = null;
  private initializedSdkKey: string | null = null;
  private messageListener = (event: MessageEvent) => this.handleWindowMessage(event);

  ngOnInit(): void {
    this.loadAll();
  }

  ngOnDestroy(): void {
    this.resetSignupAttempt();
  }

  loadAll(): void {
    this.loading.set(true);
    this.errorMessage.set(null);
    this.sdkError.set(null);
    this.service.getConfig().subscribe({
      next: (cfg) => {
        this.config.set(cfg);
        const appId = cfg.appId?.trim();
        const configId = cfg.configId?.trim();
        if (cfg.configured && appId && configId) {
          void this.preloadFacebookSdk(appId, cfg.graphApiVersion);
        } else {
          this.sdkReady.set(false);
        }
        this.service.listAssets().subscribe({
          next: (items) => {
            this.assets.set(items);
            this.loading.set(false);
          },
          error: (err: unknown) => this.handleHttpError(err),
        });
      },
      error: (err: unknown) => this.handleHttpError(err),
    });
  }

  retrySdkLoad(): void {
    const cfg = this.config();
    const appId = cfg?.appId?.trim();
    if (!cfg || !appId || !cfg.configId?.trim()) {
      return;
    }
    this.sdkLoadPromise = null;
    void this.preloadFacebookSdk(appId, cfg.graphApiVersion);
  }

  handleWindowMessage(event: MessageEvent): void {
    const trustedOrigin = isTrustedFacebookOrigin(event.origin);
    const attempt = this.currentAttempt;
    const attemptActive = Boolean(attempt && !attempt.settled);

    if (!trustedOrigin) {
      if (attemptActive) {
        this.recordDiagnostic({
          source: 'window_message',
          origin: event.origin || null,
          trustedOrigin: false,
          eventType: null,
          eventName: null,
          dataKeys: [],
          hasAuthCode: Boolean(attempt?.code),
          hasWabaId: Boolean(attempt?.wabaId),
          finishReceived: false,
          attemptActive,
          note: 'Ignored message from untrusted origin',
        });
      }
      return;
    }

    if (typeof event.data !== 'string') {
      return;
    }

    let parsed: {
      type?: string;
      event?: string;
      data?: Record<string, unknown>;
    };
    try {
      parsed = JSON.parse(event.data);
    } catch {
      this.recordDiagnostic({
        source: 'window_message',
        origin: event.origin || null,
        trustedOrigin: true,
        eventType: null,
        eventName: null,
        dataKeys: [],
        hasAuthCode: Boolean(attempt?.code),
        hasWabaId: Boolean(attempt?.wabaId),
        finishReceived: false,
        attemptActive,
        note: 'Ignored non-JSON message from trusted origin',
      });
      return;
    }

    if (!parsed || parsed.type !== 'WA_EMBEDDED_SIGNUP') {
      if (attemptActive) {
        this.recordDiagnostic({
          source: 'window_message',
          origin: event.origin || null,
          trustedOrigin: true,
          eventType: typeof parsed?.type === 'string' ? parsed.type : null,
          eventName: typeof parsed?.event === 'string' ? parsed.event : null,
          dataKeys: parsed?.data && typeof parsed.data === 'object' ? Object.keys(parsed.data) : [],
          hasAuthCode: Boolean(attempt?.code),
          hasWabaId: Boolean(attempt?.wabaId),
          finishReceived: false,
          attemptActive,
          note: 'Ignored non-WA_EMBEDDED_SIGNUP message',
        });
      }
      return;
    }

    const dataObj = parsed.data && typeof parsed.data === 'object' ? parsed.data : {};
    const dataKeys = Object.keys(dataObj);

    if (attempt && attempt.settled) {
      this.recordDiagnostic({
        source: 'window_message',
        origin: event.origin || null,
        trustedOrigin: true,
        eventType: parsed.type,
        eventName: typeof parsed.event === 'string' ? parsed.event : null,
        dataKeys,
        hasAuthCode: Boolean(attempt.code),
        hasWabaId: Boolean(attempt.wabaId),
        finishReceived: Boolean(parsed.event && EMBEDDED_SIGNUP_FINISH_EVENTS.has(parsed.event)),
        attemptActive: false,
        note: 'Ignored event for settled signup attempt',
      });
      return;
    }

    if (parsed.event && EMBEDDED_SIGNUP_FINISH_EVENTS.has(parsed.event) && parsed.data) {
      const { wabaId, source: accountIdSource } = extractAccountIdentifier(dataObj);
      const phoneNumberId =
        typeof dataObj['phone_number_id'] === 'string'
          ? dataObj['phone_number_id'].trim() || undefined
          : undefined;
      const businessId =
        typeof dataObj['business_id'] === 'string'
          ? dataObj['business_id'].trim() || undefined
          : undefined;

      this.recordDiagnostic({
        source: 'window_message',
        origin: event.origin || null,
        trustedOrigin: true,
        eventType: parsed.type,
        eventName: parsed.event,
        dataKeys,
        hasAuthCode: Boolean(attempt?.code),
        hasWabaId: Boolean(wabaId),
        finishReceived: true,
        attemptActive,
        note: wabaId
          ? `Received ${parsed.event} with ${accountIdSource}`
          : `Received ${parsed.event} without supported account identifier`,
      });

      if (attempt) {
        if (attempt.submitted) {
          return;
        }
        if (!wabaId) {
          this.abandonAttempt(
            attempt,
            'Error',
            'Meta Embedded Signup did not return a WhatsApp Business Account ID (wabaId). Please restart signup.',
          );
          return;
        }
        attempt.wabaId = wabaId;
        attempt.phoneNumberId = phoneNumberId;
        attempt.businessId = businessId;
        this.pendingWabaId = wabaId;
        this.pendingPhoneNumberId = phoneNumberId;
        this.signupStatus.set('Asset details received from Meta');
        this.schedulePartialTimeout(attempt);
        this.tryCompleteSignupAttempt(attempt);
      } else {
        this.pendingWabaId = wabaId;
        this.pendingPhoneNumberId = phoneNumberId;
        this.signupStatus.set('Asset details received from Meta');
      }
      return;
    }

    if (parsed.event === 'CANCEL') {
      const currentStep =
        typeof dataObj['current_step'] === 'string' ? dataObj['current_step'] : 'unknown';
      const message = `Embedded Signup cancelled at step: ${currentStep}.`;
      this.recordDiagnostic({
        source: 'window_message',
        origin: event.origin || null,
        trustedOrigin: true,
        eventType: parsed.type,
        eventName: 'CANCEL',
        dataKeys,
        hasAuthCode: Boolean(attempt?.code),
        hasWabaId: Boolean(attempt?.wabaId),
        finishReceived: false,
        attemptActive,
        note: `Received CANCEL (${currentStep})`,
      });
      if (attempt) {
        this.abandonAttempt(attempt, 'Cancelled', null, message);
      } else {
        this.signupStatus.set('Cancelled');
        this.diagnosticMessage.set(message);
      }
      return;
    }

    if (parsed.event === 'ERROR') {
      const message =
        typeof dataObj['error_message'] === 'string' && dataObj['error_message'].trim()
          ? dataObj['error_message']
          : 'Meta Embedded Signup reported an error.';
      this.recordDiagnostic({
        source: 'window_message',
        origin: event.origin || null,
        trustedOrigin: true,
        eventType: parsed.type,
        eventName: 'ERROR',
        dataKeys,
        hasAuthCode: Boolean(attempt?.code),
        hasWabaId: Boolean(attempt?.wabaId),
        finishReceived: false,
        attemptActive,
        note: 'Received ERROR event from Meta',
      });
      if (attempt) {
        this.abandonAttempt(attempt, 'Error', message);
      } else {
        this.signupStatus.set('Error');
        this.errorMessage.set(message);
      }
      return;
    }

    this.recordDiagnostic({
      source: 'window_message',
      origin: event.origin || null,
      trustedOrigin: true,
      eventType: parsed.type,
      eventName: typeof parsed.event === 'string' ? parsed.event : null,
      dataKeys,
      hasAuthCode: Boolean(attempt?.code),
      hasWabaId: Boolean(attempt?.wabaId),
      finishReceived: false,
      attemptActive,
      note: 'Ignored unsupported WA_EMBEDDED_SIGNUP event',
    });
  }

  connectWhatsApp(): void {
    if (this.connecting()) {
      return;
    }
    const cfg = this.config();
    const configId = cfg?.configId?.trim();
    if (!configId) {
      this.signupStatus.set('Configuration Missing');
      this.errorMessage.set(
        'WhatsApp Embedded Signup Configuration ID is missing. Configure META_EMBEDDED_SIGNUP_CONFIG_ID on the API server before connecting.',
      );
      return;
    }
    const appId = cfg?.appId?.trim();
    if (!appId) {
      this.signupStatus.set('Configuration Missing');
      this.errorMessage.set(
        'Meta App ID is missing. Configure META_APP_ID on the API server before connecting.',
      );
      return;
    }
    if (!cfg || !cfg.configured) {
      return;
    }

    this.resetSignupAttempt();
    this.signupDiagnostics.set([]);
    this.connecting.set(true);
    this.errorMessage.set(null);
    this.diagnosticMessage.set(null);
    this.signupStatus.set('Initializing OAuth state...');

    const attemptId = ++this.nextAttemptId;

    this.service.createSession().subscribe({
      next: async (session) => {
        if (attemptId !== this.nextAttemptId) {
          return;
        }
        this.activeOAuthState = session.state;
        const attempt: SignupAttempt = {
          id: attemptId,
          state: session.state,
          submitted: false,
          settled: false,
          timeoutId: null,
        };
        this.currentAttempt = attempt;

        try {
          await this.ensureFacebookSdk(appId, cfg.graphApiVersion);
          if (attempt.settled || this.currentAttempt?.id !== attemptId) {
            return;
          }
          if (!window.FB || typeof window.FB.login !== 'function') {
            throw new Error('Facebook SDK is not initialized');
          }

          this.attachMessageListener();
          this.signupStatus.set('Waiting for Meta popup...');

          window.FB.login((response) => {
            if (attempt.settled || this.currentAttempt?.id !== attemptId) {
              return;
            }
            const code =
              typeof response?.authResponse?.code === 'string'
                ? response.authResponse.code.trim() || undefined
                : undefined;
            if (!code) {
              this.recordDiagnostic({
                source: 'fb_login',
                origin: null,
                trustedOrigin: null,
                eventType: null,
                eventName: null,
                dataKeys: [],
                hasAuthCode: false,
                hasWabaId: Boolean(attempt.wabaId),
                finishReceived: Boolean(attempt.wabaId),
                attemptActive: true,
                note: 'FB.login returned without authorization code',
              });
              this.abandonAttempt(
                attempt,
                'Cancelled',
                null,
                'WhatsApp signup popup was closed before authorization completed.',
              );
              return;
            }

            attempt.code = code;
            this.recordDiagnostic({
              source: 'fb_login',
              origin: null,
              trustedOrigin: null,
              eventType: null,
              eventName: null,
              dataKeys: [],
              hasAuthCode: true,
              hasWabaId: Boolean(attempt.wabaId),
              finishReceived: Boolean(attempt.wabaId),
              attemptActive: true,
              note: 'FB.login returned authorization code',
            });
            if (!attempt.wabaId) {
              this.signupStatus.set('Authorization received, waiting for WhatsApp details...');
              this.schedulePartialTimeout(attempt);
            }
            this.tryCompleteSignupAttempt(attempt);
          }, buildEmbeddedSignupLoginOptions(configId));
        } catch {
          this.abandonAttempt(
            attempt,
            'SDK Load Failed',
            'Unable to load the official Facebook JavaScript SDK.',
          );
        }
      },
      error: (err: unknown) => {
        this.resetSignupAttempt();
        this.handleHttpError(err);
      },
    });
  }

  private attachMessageListener(): void {
    if (typeof window !== 'undefined' && !this.messageListenerAttached) {
      window.addEventListener('message', this.messageListener);
      this.messageListenerAttached = true;
    }
  }

  private detachMessageListener(): void {
    if (typeof window !== 'undefined' && this.messageListenerAttached) {
      window.removeEventListener('message', this.messageListener);
      this.messageListenerAttached = false;
    }
  }

  private clearAttemptTimeout(attempt: SignupAttempt): void {
    if (attempt.timeoutId !== null) {
      clearTimeout(attempt.timeoutId);
      attempt.timeoutId = null;
    }
  }

  private resetSignupAttempt(): void {
    if (this.currentAttempt) {
      this.currentAttempt.settled = true;
      this.currentAttempt.code = undefined;
      this.clearAttemptTimeout(this.currentAttempt);
      this.currentAttempt = null;
    }
    this.detachMessageListener();
    this.activeOAuthState = null;
    this.pendingWabaId = undefined;
    this.pendingPhoneNumberId = undefined;
  }

  private schedulePartialTimeout(attempt: SignupAttempt): void {
    if (
      attempt.settled ||
      attempt.submitted ||
      (attempt.code && attempt.wabaId) ||
      attempt.timeoutId !== null
    ) {
      return;
    }
    attempt.timeoutId = setTimeout(() => {
      attempt.timeoutId = null;
      if (attempt.settled || attempt.submitted) {
        return;
      }
      const missingPart = !attempt.code ? 'authorization code' : 'WhatsApp Business Account ID';
      this.recordDiagnostic({
        source: 'coordinator',
        origin: null,
        trustedOrigin: null,
        eventType: null,
        eventName: null,
        dataKeys: [],
        hasAuthCode: Boolean(attempt.code),
        hasWabaId: Boolean(attempt.wabaId),
        finishReceived: Boolean(attempt.wabaId),
        attemptActive: false,
        note: `Partial response timeout waiting for ${missingPart}`,
      });
      this.abandonAttempt(
        attempt,
        'Error',
        `Timed out waiting for Meta ${missingPart}. Please click Connect WhatsApp Account to try again.`,
      );
    }, SIGNUP_PARTIAL_TIMEOUT_MS);
  }

  private recordDiagnostic(entry: Omit<SignupDiagnosticEntry, 'timestamp'>): void {
    if (!this.showDevDiagnostics) {
      return;
    }
    const fullEntry: SignupDiagnosticEntry = {
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.signupDiagnostics.update((entries) => [...entries.slice(-19), fullEntry]);
    console.debug('[MetaEmbeddedSignup]', fullEntry);
  }

  private abandonAttempt(
    attempt: SignupAttempt,
    status: string,
    errorMessage: string | null,
    diagnosticMessage: string | null = null,
  ): void {
    if (attempt.settled) {
      return;
    }
    attempt.settled = true;
    attempt.code = undefined;
    this.clearAttemptTimeout(attempt);
    if (this.currentAttempt?.id === attempt.id) {
      this.currentAttempt = null;
    }
    this.detachMessageListener();
    this.connecting.set(false);
    this.signupStatus.set(status);
    if (errorMessage !== null) {
      this.errorMessage.set(errorMessage);
    }
    if (diagnosticMessage !== null) {
      this.diagnosticMessage.set(diagnosticMessage);
    }
  }

  private tryCompleteSignupAttempt(attempt: SignupAttempt): void {
    if (attempt.settled || attempt.submitted || !attempt.code || !attempt.wabaId) {
      return;
    }

    const authorizationCode = attempt.code;
    attempt.code = undefined;
    attempt.submitted = true;
    attempt.settled = true;
    this.clearAttemptTimeout(attempt);
    if (this.currentAttempt?.id === attempt.id) {
      this.currentAttempt = null;
    }
    this.detachMessageListener();

    this.signupStatus.set('Completing connection...');
    this.service
      .submitCallback({
        state: attempt.state,
        event: 'FINISH',
        code: authorizationCode,
        wabaId: attempt.wabaId,
        phoneNumberId: attempt.phoneNumberId,
        businessId: attempt.businessId,
      })
      .subscribe({
        next: (res) => {
          this.connecting.set(false);
          this.signupStatus.set('Connected');
          this.diagnosticMessage.set(res.message);
          this.loadAll();
        },
        error: (err: unknown) => this.handleHttpError(err),
      });
  }

  disconnect(wabaId: string): void {
    this.service.disconnectWaba(wabaId).subscribe({
      next: () => {
        this.diagnosticMessage.set('WhatsApp Business Account disconnected.');
        this.loadAll();
      },
      error: (err: unknown) => this.handleHttpError(err),
    });
  }

  private async preloadFacebookSdk(appId: string, version: string): Promise<void> {
    try {
      await this.ensureFacebookSdk(appId, version);
    } catch {
      // sdkError signal captures preload failure without blocking the rest of the setup page
    }
  }

  private ensureFacebookSdk(appId: string, version: string): Promise<void> {
    if (typeof window === 'undefined') {
      return Promise.reject(new Error('Browser window is unavailable'));
    }

    const sdkKey = `${appId}:${version}`;
    if (window.FB && typeof window.FB.login === 'function') {
      if (this.initializedSdkKey !== sdkKey && typeof window.FB.init === 'function') {
        window.FB.init({ appId, cookie: true, xfbml: true, version });
        this.initializedSdkKey = sdkKey;
      }
      this.sdkReady.set(true);
      this.sdkLoading.set(false);
      this.sdkError.set(null);
      return Promise.resolve();
    }

    if (this.sdkLoadPromise) {
      return this.sdkLoadPromise;
    }

    this.sdkLoading.set(true);
    this.sdkError.set(null);
    this.sdkLoadPromise = new Promise<void>((resolve, reject) => {
      window.fbAsyncInit = () => {
        window.FB?.init({ appId, cookie: true, xfbml: true, version });
        this.initializedSdkKey = sdkKey;
        this.sdkReady.set(true);
        this.sdkLoading.set(false);
        this.sdkError.set(null);
        resolve();
      };

      const existingScript = document.getElementById('facebook-jssdk') as HTMLScriptElement | null;
      if (existingScript) {
        existingScript.onerror = () => {
          this.sdkLoadPromise = null;
          this.sdkReady.set(false);
          this.sdkLoading.set(false);
          this.sdkError.set('Unable to load the official Facebook JavaScript SDK.');
          reject(new Error('Failed to load Facebook SDK'));
        };
        return;
      }

      const script = document.createElement('script');
      script.id = 'facebook-jssdk';
      script.src = 'https://connect.facebook.net/en_US/sdk.js';
      script.async = true;
      script.defer = true;
      script.onerror = () => {
        this.sdkLoadPromise = null;
        this.sdkReady.set(false);
        this.sdkLoading.set(false);
        this.sdkError.set('Unable to load the official Facebook JavaScript SDK.');
        reject(new Error('Failed to load Facebook SDK'));
      };
      document.head.appendChild(script);
    });

    return this.sdkLoadPromise;
  }

  private handleHttpError(err: unknown): void {
    this.loading.set(false);
    this.connecting.set(false);
    this.errorMessage.set(
      err instanceof HttpErrorResponse
        ? String(err.error?.error?.message ?? 'Meta integration request failed.')
        : 'Meta integration request failed.',
    );
  }
}
