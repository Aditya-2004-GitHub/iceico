import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ContactsApiService } from './contacts.service';

@Component({
  selector: 'app-contact-form',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="d-flex justify-content-between align-items-center mb-4">
      <div>
        <h1 class="h3 mb-1">{{ isEdit() ? 'Edit Contact' : 'New Contact' }}</h1>
        <p class="text-muted mb-0">
          Creating a contact sets consent to <strong>UNKNOWN</strong> until explicit opt-in is
          recorded.
        </p>
      </div>
      <a routerLink="/contacts" class="btn btn-outline-secondary btn-sm">Back to Contacts</a>
    </div>

    @if (error()) {
      <div class="alert alert-danger" role="alert">{{ error() }}</div>
    }

    <div class="card border-0 shadow-sm">
      <div class="card-body">
        @if (loading()) {
          <div class="text-muted py-3">Loading contact...</div>
        } @else {
          <form (ngSubmit)="submit()">
            <div class="row g-3">
              <div class="col-12 col-md-4">
                <label class="form-label">Phone Number (E.164 or local)</label>
                <input
                  type="text"
                  class="form-control"
                  name="phone"
                  required
                  placeholder="+919876543210"
                  [(ngModel)]="phone"
                />
              </div>
              <div class="col-12 col-md-2">
                <label class="form-label">Default Country Code</label>
                <input
                  type="text"
                  class="form-control"
                  name="defaultCountryCode"
                  placeholder="+91"
                  [(ngModel)]="defaultCountryCode"
                />
              </div>
              <div class="col-12 col-md-6">
                <label class="form-label">Full Name</label>
                <input
                  type="text"
                  class="form-control"
                  name="name"
                  placeholder="Jane Doe"
                  [(ngModel)]="name"
                />
              </div>
              <div class="col-12 col-md-6">
                <label class="form-label">Email</label>
                <input
                  type="email"
                  class="form-control"
                  name="email"
                  placeholder="jane@example.com"
                  [(ngModel)]="email"
                />
              </div>
              <div class="col-12 col-md-6">
                <label class="form-label">Source</label>
                <input
                  type="text"
                  class="form-control"
                  name="source"
                  placeholder="manual"
                  [(ngModel)]="source"
                />
              </div>
            </div>

            <div class="mt-4 d-flex gap-2">
              <button type="submit" class="btn btn-success" [disabled]="saving()">
                {{ saving() ? 'Saving...' : isEdit() ? 'Save Changes' : 'Create Contact' }}
              </button>
              <a routerLink="/contacts" class="btn btn-outline-secondary">Cancel</a>
            </div>
          </form>
        }
      </div>
    </div>
  `,
})
export class ContactFormComponent implements OnInit {
  private readonly contactsApi = inject(ContactsApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);

  readonly isEdit = signal(false);
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly error = signal<string | null>(null);

  contactId: string | null = null;
  phone = '';
  defaultCountryCode = '+91';
  name = '';
  email = '';
  source = 'manual';

  ngOnInit(): void {
    const id = this.route.snapshot.paramMap.get('contactId');
    if (id) {
      this.contactId = id;
      this.isEdit.set(true);
      this.loading.set(true);
      this.contactsApi.getDetails(id).subscribe({
        next: ({ contact }) => {
          this.phone = contact.phoneE164;
          this.name = contact.name ?? '';
          this.email = contact.email ?? '';
          this.source = contact.source;
          this.loading.set(false);
        },
        error: (err) => {
          this.error.set(err?.error?.error?.message ?? 'Failed to load contact');
          this.loading.set(false);
        },
      });
    }
  }

  submit(): void {
    this.saving.set(true);
    this.error.set(null);

    const payload = {
      phone: this.phone.trim(),
      defaultCountryCode: this.defaultCountryCode.trim() || undefined,
      name: this.name.trim() || null,
      email: this.email.trim() || null,
      source: this.source.trim() || 'manual',
    };

    const req$ =
      this.isEdit() && this.contactId
        ? this.contactsApi.update(this.contactId, payload)
        : this.contactsApi.create(payload);

    req$.subscribe({
      next: (saved) => {
        this.saving.set(false);
        void this.router.navigate(['/contacts', saved.id]);
      },
      error: (err) => {
        this.error.set(err?.error?.error?.message ?? 'Failed to save contact');
        this.saving.set(false);
      },
    });
  }
}
