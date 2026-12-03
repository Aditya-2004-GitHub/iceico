import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import type { ContactDto, MessageTemplateDto } from '@whatsapp-saas/shared-types';
import { ContactsApiService } from '../contacts/contacts.service';
import { TemplatesApiService } from '../templates/templates.service';
import { MessagesApiService } from './messages.service';

@Component({
  selector: 'app-message-compose',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="d-flex justify-content-between align-items-center mb-4">
      <div>
        <h1 class="h3 mb-1">Compose WhatsApp Message</h1>
        <p class="text-muted mb-0">
          Queue an outbound text or approved template message. Consent and suppression rules are
          enforced at enqueue and again before Meta dispatch.
        </p>
      </div>
      <a routerLink="/messages" class="btn btn-outline-secondary btn-sm">Back to Messages</a>
    </div>

    @if (error()) {
      <div class="alert alert-danger" role="alert">{{ error() }}</div>
    }

    <div class="card border-0 shadow-sm">
      <div class="card-body">
        <form (ngSubmit)="submit()">
          <div class="row g-3">
            <div class="col-12 col-md-6">
              <label class="form-label">Recipient Contact</label>
              <select class="form-select" name="contactId" required [(ngModel)]="contactId">
                <option value="">Select active contact...</option>
                @for (c of contacts(); track c.id) {
                  <option [value]="c.id">
                    {{ c.name || c.phoneE164 }} ({{ c.phoneE164 }} - {{ c.consentStatus }})
                  </option>
                }
              </select>
            </div>

            <div class="col-12 col-md-3">
              <label class="form-label">Message Type</label>
              <select class="form-select" name="mode" [(ngModel)]="mode">
                <option value="TEXT">Text Message</option>
                <option value="TEMPLATE">Approved Template</option>
              </select>
            </div>

            <div class="col-12 col-md-3">
              <label class="form-label">Purpose</label>
              <select class="form-select" name="purpose" [(ngModel)]="purpose">
                <option value="whatsapp_transactional">Transactional</option>
                <option value="whatsapp_utility">Utility</option>
                <option value="whatsapp_marketing">Marketing (Opt-In Required)</option>
              </select>
            </div>

            @if (mode === 'TEXT') {
              <div class="col-12">
                <label class="form-label">Message Body</label>
                <textarea
                  class="form-control"
                  name="body"
                  rows="4"
                  required
                  maxlength="4096"
                  placeholder="Write your WhatsApp message..."
                  [(ngModel)]="body"
                ></textarea>
              </div>
            } @else {
              <div class="col-12">
                <label class="form-label">Approved Template</label>
                <select class="form-select" name="templateId" required [(ngModel)]="templateId">
                  <option value="">Select approved template...</option>
                  @for (tpl of templates(); track tpl.id) {
                    <option [value]="tpl.id">
                      {{ tpl.name }} ({{ tpl.language }} - {{ tpl.category }})
                    </option>
                  }
                </select>
              </div>
            }
          </div>

          <div class="mt-4 d-flex gap-2">
            <button type="submit" class="btn btn-success" [disabled]="sending() || !isFormValid()">
              {{ sending() ? 'Queueing...' : 'Queue Message' }}
            </button>
            <a routerLink="/messages" class="btn btn-outline-secondary">Cancel</a>
          </div>
        </form>
      </div>
    </div>
  `,
})
export class MessageComposeComponent implements OnInit {
  private readonly contactsApi = inject(ContactsApiService);
  private readonly templatesApi = inject(TemplatesApiService);
  private readonly messagesApi = inject(MessagesApiService);
  private readonly router = inject(Router);

  readonly contacts = signal<ContactDto[]>([]);
  readonly templates = signal<MessageTemplateDto[]>([]);
  readonly sending = signal(false);
  readonly error = signal<string | null>(null);

  contactId = '';
  mode: 'TEXT' | 'TEMPLATE' = 'TEXT';
  purpose: 'whatsapp_marketing' | 'whatsapp_transactional' | 'whatsapp_utility' =
    'whatsapp_transactional';
  body = '';
  templateId = '';

  ngOnInit(): void {
    this.contactsApi.list({ status: 'active', pageSize: 100 }).subscribe({
      next: (res) => this.contacts.set(res.items),
    });
    this.templatesApi.list({ status: 'APPROVED', pageSize: 100 }).subscribe({
      next: (res) => this.templates.set(res.items),
    });
  }

  isFormValid(): boolean {
    if (!this.contactId) return false;
    if (this.mode === 'TEXT') return this.body.trim().length > 0;
    return Boolean(this.templateId);
  }

  submit(): void {
    if (!this.isFormValid()) return;
    this.sending.set(true);
    this.error.set(null);

    const req$ =
      this.mode === 'TEXT'
        ? this.messagesApi.sendText({
            contactId: this.contactId,
            body: this.body.trim(),
            purpose: this.purpose,
          })
        : this.messagesApi.sendTemplate({
            contactId: this.contactId,
            templateId: this.templateId,
            purpose: this.purpose,
          });

    req$.subscribe({
      next: (res) => {
        this.sending.set(false);
        void this.router.navigate(['/messages', res.message.id]);
      },
      error: (err) => {
        this.error.set(err?.error?.error?.message ?? 'Failed to queue message');
        this.sending.set(false);
      },
    });
  }
}
