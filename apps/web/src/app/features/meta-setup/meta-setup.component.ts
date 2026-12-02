import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, OnDestroy, OnInit, signal } from '@angular/core';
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

const ALLOWED_META_ORIGINS = new Set(['https://www.facebook.com', 'https://web.facebook.com']);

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
          WhatsApp Integration (Spike)
        </h1>
        <p class="text-muted mb-0">
          Connect a test WhatsApp Business Account via Meta Embedded Signup.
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
        <p class="text-muted small mt-2">Loading Meta integration status...</p>
      </div>
    } @else if (errorMessage()) {
      <div
        class="alert alert-danger d-flex justify-content-between align-items-center"
        role="alert"
      >
        <span><i class="fa-solid fa-circle-exclamation me-2"></i>{{ errorMessage() }}</span>
        <button type="button" class="btn btn-outline-danger btn-sm" (click)="loadAll()">
          Retry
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
            <div class="card-header bg-white fw-semibold">Meta App Configuration Status</div>
            <div class="card-body small">
              @if (config(); as cfg) {
                <dl class="row mb-3">
                  <dt class="col-sm-5 text-muted">Integration Status</dt>
                  <dd class="col-sm-7">
                    <span
                      class="badge"
                      [class.text-bg-success]="cfg.configured"
                      [class.text-bg-secondary]="!cfg.configured"
                    >
                      {{ cfg.configured ? 'Configured' : 'Not Configured' }}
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
                  [disabled]="!cfg.configured || connecting()"
                  (click)="connectWhatsApp()"
                >
                  @if (connecting()) {
                    <span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>
                    Connecting...
                  } @else {
                    <i class="fa-solid fa-link me-2"></i>
                    Connect WhatsApp Account
                  }
                </button>

                @if (!cfg.configured) {
                  <p class="text-muted mt-2 mb-0">
                    Configure <code>META_APP_ID</code> and <code>META_CONFIG_ID</code> on the API
                    server to enable Embedded Signup.
                  </p>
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
  readonly signupStatus = signal<string>('Idle');

  private activeOAuthState: string | null = null;
  private pendingWabaId: string | undefined;
  private pendingPhoneNumberId: string | undefined;
  private messageListener = (event: MessageEvent) => this.handleWindowMessage(event);

  ngOnInit(): void {
    if (typeof window !== 'undefined') {
      window.addEventListener('message', this.messageListener);
    }
    this.loadAll();
  }

  ngOnDestroy(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('message', this.messageListener);
    }
  }

  loadAll(): void {
    this.loading.set(true);
    this.errorMessage.set(null);
    this.service.getConfig().subscribe({
      next: (cfg) => {
        this.config.set(cfg);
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

  handleWindowMessage(event: MessageEvent): void {
    if (!ALLOWED_META_ORIGINS.has(event.origin) || typeof event.data !== 'string') {
      return;
    }

    try {
      const parsed = JSON.parse(event.data) as {
        type?: string;
        event?: string;
        data?: {
          waba_id?: string;
          phone_number_id?: string;
          current_step?: string;
          error_message?: string;
        };
      };
      if (parsed.type !== 'WA_EMBEDDED_SIGNUP') {
        return;
      }
      if (parsed.event === 'FINISH' && parsed.data) {
        this.pendingWabaId = parsed.data.waba_id;
        this.pendingPhoneNumberId = parsed.data.phone_number_id;
        this.signupStatus.set('Asset details received from Meta');
      } else if (parsed.event === 'CANCEL') {
        this.signupStatus.set('Cancelled');
        this.diagnosticMessage.set(
          `Embedded Signup cancelled at step: ${parsed.data?.current_step ?? 'unknown'}.`,
        );
      } else if (parsed.event === 'ERROR') {
        this.signupStatus.set('Error');
        this.errorMessage.set(
          parsed.data?.error_message ?? 'Meta Embedded Signup reported an error.',
        );
      }
    } catch {
      // Ignore unrelated postMessage payloads
    }
  }

  connectWhatsApp(): void {
    const cfg = this.config();
    if (!cfg || !cfg.configured || this.connecting()) {
      return;
    }
    this.connecting.set(true);
    this.errorMessage.set(null);
    this.diagnosticMessage.set(null);
    this.signupStatus.set('Initializing OAuth state...');

    this.service.createSession().subscribe({
      next: async (session) => {
        this.activeOAuthState = session.state;
        try {
          await this.ensureFacebookSdk(cfg.appId!, cfg.graphApiVersion);
          this.signupStatus.set('Waiting for Meta popup...');
          window.FB!.login((response) => {
            const code = response?.authResponse?.code;
            if (!code || !this.activeOAuthState) {
              this.connecting.set(false);
              this.signupStatus.set('Cancelled');
              return;
            }
            this.service
              .submitCallback({
                state: this.activeOAuthState,
                event: 'FINISH',
                code,
                wabaId: this.pendingWabaId,
                phoneNumberId: this.pendingPhoneNumberId,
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
          }, buildEmbeddedSignupLoginOptions(cfg.configId!));
        } catch {
          this.connecting.set(false);
          this.signupStatus.set('SDK Load Failed');
          this.errorMessage.set('Unable to load the official Facebook JavaScript SDK.');
        }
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

  private ensureFacebookSdk(appId: string, version: string): Promise<void> {
    if (typeof window !== 'undefined' && window.FB) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      window.fbAsyncInit = () => {
        window.FB?.init({ appId, cookie: true, xfbml: true, version });
        resolve();
      };
      const script = document.createElement('script');
      script.src = 'https://connect.facebook.net/en_US/sdk.js';
      script.async = true;
      script.defer = true;
      script.onerror = () => reject(new Error('Failed to load Facebook SDK'));
      document.head.appendChild(script);
    });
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
