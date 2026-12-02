import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import type {
  ConsentRecordDto,
  ContactDto,
  ContactSuppressionDto,
} from '@whatsapp-saas/shared-types';
import { ContactsApiService } from './contacts.service';

@Component({
  selector: 'app-contact-detail',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
      <div>
        <h1 class="h3 mb-1">{{ contact()?.name || 'Contact Details' }}</h1>
        <p class="text-muted mb-0">
          Explicit WhatsApp consent management and immutable audit history.
        </p>
      </div>
      <div class="d-flex gap-2">
        @if (contact()) {
          <a
            [routerLink]="['/contacts', contact()!.id, 'edit']"
            class="btn btn-outline-primary btn-sm"
          >
            Edit Contact
          </a>
        }
        <a routerLink="/contacts" class="btn btn-outline-secondary btn-sm">Back to Contacts</a>
      </div>
    </div>

    @if (error()) {
      <div class="alert alert-danger" role="alert">{{ error() }}</div>
    }
    @if (success()) {
      <div class="alert alert-success" role="alert">{{ success() }}</div>
    }

    @if (loading()) {
      <div class="card border-0 shadow-sm">
        <div class="card-body text-center py-5 text-muted">Loading contact details...</div>
      </div>
    } @else if (contact()) {
      <div class="row g-4">
        <div class="col-12 col-lg-5">
          <div class="card border-0 shadow-sm mb-4">
            <div class="card-header bg-white fw-semibold">Profile &amp; Suppression</div>
            <div class="card-body">
              <dl class="row mb-0">
                <dt class="col-sm-4 text-muted">Phone</dt>
                <dd class="col-sm-8">
                  <code>{{ contact()!.phoneE164 }}</code>
                </dd>
                <dt class="col-sm-4 text-muted">Email</dt>
                <dd class="col-sm-8">{{ contact()!.email || '—' }}</dd>
                <dt class="col-sm-4 text-muted">Source</dt>
                <dd class="col-sm-8">{{ contact()!.source }}</dd>
                <dt class="col-sm-4 text-muted">Consent</dt>
                <dd class="col-sm-8">
                  <span
                    class="badge"
                    [class.bg-success]="contact()!.consentStatus === 'OPTED_IN'"
                    [class.bg-danger]="contact()!.consentStatus === 'OPTED_OUT'"
                    [class.bg-secondary]="contact()!.consentStatus === 'UNKNOWN'"
                  >
                    {{ contact()!.consentStatus }}
                  </span>
                </dd>
              </dl>

              @if (suppression()) {
                <hr />
                <div class="small">
                  <div class="fw-semibold mb-1">Messaging Policy Check</div>
                  <div>
                    Marketing sends:
                    <strong
                      [class.text-success]="suppression()!.marketingAllowed"
                      [class.text-danger]="!suppression()!.marketingAllowed"
                    >
                      {{ suppression()!.marketingAllowed ? 'Allowed' : 'Blocked' }}
                    </strong>
                  </div>
                  <div>
                    Transactional/Utility:
                    <strong
                      [class.text-success]="suppression()!.transactionalAllowed"
                      [class.text-danger]="!suppression()!.transactionalAllowed"
                    >
                      {{ suppression()!.transactionalAllowed ? 'Allowed' : 'Suppressed' }}
                    </strong>
                  </div>
                  <p class="text-muted mt-1 mb-0">{{ suppression()!.reason }}</p>
                </div>
              }
            </div>
          </div>

          <div class="card border-0 shadow-sm">
            <div class="card-header bg-white fw-semibold">Record Explicit Consent</div>
            <div class="card-body">
              <div class="mb-2">
                <label class="form-label small">Consent Action</label>
                <select class="form-select" [(ngModel)]="consentAction">
                  <option value="OPTED_IN">Opt-In (OPTED_IN)</option>
                  <option value="OPTED_OUT">Opt-Out (OPTED_OUT)</option>
                </select>
              </div>
              <div class="mb-2">
                <label class="form-label small">Purpose</label>
                <input type="text" class="form-control" [(ngModel)]="purpose" />
              </div>
              <div class="mb-2">
                <label class="form-label small">Source</label>
                <input
                  type="text"
                  class="form-control"
                  placeholder="web_form, whatsapp_keyword, support_ticket"
                  [(ngModel)]="consentSource"
                />
              </div>
              <div class="mb-3">
                <label class="form-label small">Evidence Reference (optional)</label>
                <input
                  type="text"
                  class="form-control"
                  placeholder="ticket-123 or form-submission-id"
                  [(ngModel)]="evidenceRef"
                />
              </div>
              <button
                type="button"
                class="btn btn-success w-100"
                [disabled]="savingConsent()"
                (click)="submitConsent()"
              >
                {{ savingConsent() ? 'Recording...' : 'Record Consent Change' }}
              </button>
            </div>
          </div>
        </div>

        <div class="col-12 col-lg-7">
          <div class="card border-0 shadow-sm">
            <div class="card-header bg-white fw-semibold">Consent History (Append-Only)</div>
            <div class="table-responsive">
              <table class="table table-sm align-middle mb-0">
                <thead class="table-light">
                  <tr>
                    <th>Status</th>
                    <th>Purpose</th>
                    <th>Source</th>
                    <th>Evidence</th>
                    <th>Captured At</th>
                  </tr>
                </thead>
                <tbody>
                  @if (history().length === 0) {
                    <tr>
                      <td colspan="5" class="text-center text-muted py-4">
                        No consent events recorded yet.
                      </td>
                    </tr>
                  } @else {
                    @for (rec of history(); track rec.id) {
                      <tr>
                        <td>
                          <span
                            class="badge"
                            [class.bg-success]="rec.status === 'OPTED_IN'"
                            [class.bg-danger]="rec.status === 'OPTED_OUT'"
                            [class.bg-secondary]="rec.status === 'UNKNOWN'"
                          >
                            {{ rec.status }}
                          </span>
                        </td>
                        <td>{{ rec.purpose }}</td>
                        <td>{{ rec.source }}</td>
                        <td>{{ rec.evidenceRef || '—' }}</td>
                        <td class="small text-muted">{{ rec.capturedAt }}</td>
                      </tr>
                    }
                  }
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    }
  `,
})
export class ContactDetailComponent implements OnInit {
  private readonly contactsApi = inject(ContactsApiService);
  private readonly route = inject(ActivatedRoute);

  readonly contact = signal<ContactDto | null>(null);
  readonly history = signal<ConsentRecordDto[]>([]);
  readonly suppression = signal<ContactSuppressionDto | null>(null);
  readonly loading = signal(false);
  readonly savingConsent = signal(false);
  readonly error = signal<string | null>(null);
  readonly success = signal<string | null>(null);

  consentAction: 'OPTED_IN' | 'OPTED_OUT' = 'OPTED_IN';
  purpose = 'whatsapp_marketing';
  consentSource = 'manual_dashboard';
  evidenceRef = '';

  ngOnInit(): void {
    const id = this.route.snapshot.paramMap.get('contactId');
    if (id) {
      this.loadDetails(id);
    }
  }

  loadDetails(contactId: string): void {
    this.loading.set(true);
    this.error.set(null);
    this.contactsApi.getDetails(contactId).subscribe({
      next: (res) => {
        this.contact.set(res.contact);
        this.history.set(res.consentHistory);
        this.suppression.set(res.suppression);
        this.loading.set(false);
      },
      error: (err) => {
        this.error.set(err?.error?.error?.message ?? 'Failed to load contact details');
        this.loading.set(false);
      },
    });
  }

  submitConsent(): void {
    const current = this.contact();
    if (!current) return;

    this.savingConsent.set(true);
    this.error.set(null);
    this.success.set(null);

    this.contactsApi
      .recordConsent(current.id, {
        status: this.consentAction,
        purpose: this.purpose.trim() || 'whatsapp_marketing',
        source: this.consentSource.trim() || 'manual_dashboard',
        evidenceRef: this.evidenceRef.trim() || null,
      })
      .subscribe({
        next: (res) => {
          this.success.set(
            res.idempotent
              ? 'Consent already matches the latest record (idempotent).'
              : 'Consent change recorded.',
          );
          this.savingConsent.set(false);
          this.loadDetails(current.id);
        },
        error: (err) => {
          this.error.set(err?.error?.error?.message ?? 'Failed to record consent');
          this.savingConsent.set(false);
        },
      });
  }
}
