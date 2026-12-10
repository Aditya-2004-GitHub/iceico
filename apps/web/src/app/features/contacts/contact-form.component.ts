import {
  Component,
  ElementRef,
  HostListener,
  inject,
  OnInit,
  signal,
  ViewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ContactsApiService } from './contacts.service';

export interface CountryCodeOption {
  name: string;
  iso: string;
  code: string;
}

export const COUNTRY_CODE_OPTIONS: ReadonlyArray<CountryCodeOption> = [
  { name: 'India', iso: 'IN', code: '+91' },
  { name: 'United States / Canada', iso: 'US/CA', code: '+1' },
  { name: 'United Kingdom', iso: 'GB', code: '+44' },
  { name: 'United Arab Emirates', iso: 'AE', code: '+971' },
  { name: 'Saudi Arabia', iso: 'SA', code: '+966' },
  { name: 'Singapore', iso: 'SG', code: '+65' },
  { name: 'Australia', iso: 'AU', code: '+61' },
  { name: 'Germany', iso: 'DE', code: '+49' },
  { name: 'France', iso: 'FR', code: '+33' },
  { name: 'Japan', iso: 'JP', code: '+81' },
  { name: 'China', iso: 'CN', code: '+86' },
  { name: 'Brazil', iso: 'BR', code: '+55' },
  { name: 'South Africa', iso: 'ZA', code: '+27' },
  { name: 'Nigeria', iso: 'NG', code: '+234' },
  { name: 'Kenya', iso: 'KE', code: '+254' },
  { name: 'Pakistan', iso: 'PK', code: '+92' },
  { name: 'Bangladesh', iso: 'BD', code: '+880' },
  { name: 'Sri Lanka', iso: 'LK', code: '+94' },
  { name: 'Nepal', iso: 'NP', code: '+977' },
  { name: 'Indonesia', iso: 'ID', code: '+62' },
  { name: 'Malaysia', iso: 'MY', code: '+60' },
  { name: 'Philippines', iso: 'PH', code: '+63' },
  { name: 'Thailand', iso: 'TH', code: '+66' },
  { name: 'Vietnam', iso: 'VN', code: '+84' },
  { name: 'South Korea', iso: 'KR', code: '+82' },
  { name: 'Italy', iso: 'IT', code: '+39' },
  { name: 'Spain', iso: 'ES', code: '+34' },
  { name: 'Netherlands', iso: 'NL', code: '+31' },
  { name: 'Switzerland', iso: 'CH', code: '+41' },
  { name: 'Sweden', iso: 'SE', code: '+46' },
  { name: 'Norway', iso: 'NO', code: '+47' },
  { name: 'Denmark', iso: 'DK', code: '+45' },
  { name: 'Poland', iso: 'PL', code: '+48' },
  { name: 'Turkey', iso: 'TR', code: '+90' },
  { name: 'Egypt', iso: 'EG', code: '+20' },
  { name: 'Qatar', iso: 'QA', code: '+974' },
  { name: 'Kuwait', iso: 'KW', code: '+965' },
  { name: 'Oman', iso: 'OM', code: '+968' },
  { name: 'Bahrain', iso: 'BH', code: '+973' },
  { name: 'Israel', iso: 'IL', code: '+972' },
  { name: 'Mexico', iso: 'MX', code: '+52' },
  { name: 'Argentina', iso: 'AR', code: '+54' },
  { name: 'Colombia', iso: 'CO', code: '+57' },
  { name: 'New Zealand', iso: 'NZ', code: '+64' },
  { name: 'Ireland', iso: 'IE', code: '+353' },
  { name: 'Portugal', iso: 'PT', code: '+351' },
  { name: 'Russia / Kazakhstan', iso: 'RU/KZ', code: '+7' },
];

@Component({
  selector: 'app-contact-form',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="d-flex justify-content-between align-items-center mb-4">
      <div>
        <h1 class="h3 mb-1">{{ isEdit() ? 'Edit Contact' : 'New Contact' }}</h1>
        <p class="text-muted mb-0">
          @if (isEdit()) {
            Update contact details. Phone numbers are normalized to E.164 format.
          } @else {
            Creating a contact sets consent to <strong>UNKNOWN</strong> until explicit opt-in is
            recorded.
          }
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
                <label class="form-label" for="contact-phone">Phone Number (E.164 or local)</label>
                <input
                  id="contact-phone"
                  type="text"
                  class="form-control"
                  name="phone"
                  required
                  placeholder="+919876543210"
                  [(ngModel)]="phone"
                />
              </div>
              <div class="col-12 col-md-3 position-relative" #countryCodeContainer>
                <label class="form-label" for="contact-country-code">Default Country Code</label>
                <div class="input-group">
                  <input
                    id="contact-country-code"
                    #countryCodeInput
                    type="text"
                    class="form-control"
                    name="defaultCountryCode"
                    placeholder="+91"
                    [(ngModel)]="defaultCountryCode"
                    (ngModelChange)="onManualCountryCodeChange()"
                  />
                  <button
                    type="button"
                    class="btn btn-outline-secondary dropdown-toggle"
                    aria-label="Choose country code"
                    [attr.aria-expanded]="countryDropdownOpen()"
                    (click)="toggleCountryDropdown()"
                  >
                    {{ selectedCountryBadge() }}
                  </button>
                </div>
                @if (countryDropdownOpen()) {
                  <div
                    class="dropdown-menu show w-100 p-2 shadow-sm mt-1"
                    style="z-index: 1050"
                    role="listbox"
                    aria-label="Country code options"
                  >
                    <input
                      type="search"
                      class="form-control form-control-sm mb-2"
                      placeholder="Search country or code..."
                      aria-label="Search country code"
                      [ngModel]="countrySearch()"
                      (ngModelChange)="countrySearch.set($event)"
                      [ngModelOptions]="{ standalone: true }"
                    />
                    <div style="max-height: 220px; overflow-y: auto">
                      @for (option of filteredCountryOptions(); track option.iso + option.code) {
                        <button
                          type="button"
                          class="dropdown-item d-flex justify-content-between align-items-center rounded-1"
                          [class.active]="isCountrySelected(option)"
                          (click)="selectCountryOption(option)"
                        >
                          <span class="text-truncate me-2"
                            >{{ option.name }} ({{ option.iso }})</span
                          >
                          <span class="font-monospace small">{{ option.code }}</span>
                        </button>
                      } @empty {
                        <div class="dropdown-item-text text-muted small">
                          No matching country found.
                        </div>
                      }
                    </div>
                    <div class="dropdown-divider my-1"></div>
                    <button
                      type="button"
                      class="dropdown-item d-flex justify-content-between align-items-center rounded-1 fw-medium"
                      [class.active]="isOtherSelected()"
                      (click)="selectOtherCountryCode()"
                    >
                      <span>Other (Enter manually)</span>
                      <span class="small opacity-75">Custom</span>
                    </button>
                  </div>
                }
              </div>
              <div class="col-12 col-md-5">
                <label class="form-label" for="contact-name">Full Name</label>
                <input
                  id="contact-name"
                  type="text"
                  class="form-control"
                  name="name"
                  placeholder="Jane Doe"
                  [(ngModel)]="name"
                />
              </div>
              <div class="col-12 col-md-6">
                <label class="form-label" for="contact-email">Email</label>
                <input
                  id="contact-email"
                  type="email"
                  class="form-control"
                  name="email"
                  placeholder="jane@example.com"
                  [(ngModel)]="email"
                />
              </div>
              <div class="col-12 col-md-6">
                <label class="form-label" for="contact-source">Source</label>
                <input
                  id="contact-source"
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

  @ViewChild('countryCodeContainer') private countryCodeContainer?: ElementRef<HTMLElement>;
  @ViewChild('countryCodeInput') private countryCodeInput?: ElementRef<HTMLInputElement>;

  readonly isEdit = signal(false);
  readonly loading = signal(false);
  readonly saving = signal(false);
  readonly error = signal<string | null>(null);
  readonly countryDropdownOpen = signal(false);
  readonly countrySearch = signal('');
  readonly forceOtherMode = signal(false);

  contactId: string | null = null;
  phone = '';
  defaultCountryCode = '+91';
  name = '';
  email = '';
  source = 'manual';

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    if (!this.countryDropdownOpen()) {
      return;
    }
    const target = event.target as Node | null;
    if (target && this.countryCodeContainer?.nativeElement.contains(target)) {
      return;
    }
    this.countryDropdownOpen.set(false);
  }

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    this.countryDropdownOpen.set(false);
  }

  ngOnInit(): void {
    const id = this.route.snapshot.paramMap.get('contactId');
    if (id) {
      this.contactId = id;
      this.isEdit.set(true);
      this.loading.set(true);
      this.contactsApi.getDetails(id).subscribe({
        next: ({ contact }) => {
          this.phone = contact.phoneE164;
          this.defaultCountryCode = this.inferCountryCode(contact.phoneE164) ?? '+91';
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

  toggleCountryDropdown(): void {
    const next = !this.countryDropdownOpen();
    this.countryDropdownOpen.set(next);
    if (next) {
      this.countrySearch.set('');
    }
  }

  filteredCountryOptions(): ReadonlyArray<CountryCodeOption> {
    const query = this.countrySearch().trim().toLowerCase();
    if (!query) {
      return COUNTRY_CODE_OPTIONS;
    }
    const normalizedQuery = query.startsWith('+') ? query.slice(1) : query;
    return COUNTRY_CODE_OPTIONS.filter(
      (option) =>
        option.name.toLowerCase().includes(query) ||
        option.iso.toLowerCase().includes(query) ||
        option.code.toLowerCase().includes(query) ||
        option.code.slice(1).includes(normalizedQuery),
    );
  }

  selectCountryOption(option: CountryCodeOption): void {
    this.defaultCountryCode = option.code;
    this.forceOtherMode.set(false);
    this.countryDropdownOpen.set(false);
  }

  selectOtherCountryCode(): void {
    this.forceOtherMode.set(true);
    this.countryDropdownOpen.set(false);
    setTimeout(() => {
      this.countryCodeInput?.nativeElement.focus();
      this.countryCodeInput?.nativeElement.select();
    });
  }

  onManualCountryCodeChange(): void {
    this.forceOtherMode.set(false);
  }

  isCountrySelected(option: CountryCodeOption): boolean {
    if (this.forceOtherMode()) {
      return false;
    }
    return this.normalizedCountryCode() === option.code;
  }

  isOtherSelected(): boolean {
    if (this.forceOtherMode()) {
      return true;
    }
    const normalized = this.normalizedCountryCode();
    return (
      Boolean(normalized) && !COUNTRY_CODE_OPTIONS.some((option) => option.code === normalized)
    );
  }

  selectedCountryBadge(): string {
    if (this.forceOtherMode()) {
      return 'Other';
    }
    const normalized = this.normalizedCountryCode();
    const match = COUNTRY_CODE_OPTIONS.find((option) => option.code === normalized);
    return match ? match.iso : 'Other';
  }

  private normalizedCountryCode(): string {
    const trimmed = this.defaultCountryCode.trim();
    if (!trimmed) {
      return '';
    }
    return trimmed.startsWith('+') ? trimmed : `+${trimmed}`;
  }

  private inferCountryCode(phoneE164: string): string | null {
    const trimmed = phoneE164.trim();
    if (!trimmed.startsWith('+')) {
      return null;
    }
    const sorted = [...COUNTRY_CODE_OPTIONS].sort((a, b) => b.code.length - a.code.length);
    return sorted.find((option) => trimmed.startsWith(option.code))?.code ?? null;
  }

  submit(): void {
    this.error.set(null);

    const trimmedPhone = this.phone.trim();
    if (!trimmedPhone) {
      this.error.set('Phone number is required (e.g. +919876543210 or 9876543210).');
      return;
    }

    const trimmedCountryCode = this.defaultCountryCode.trim();
    if (trimmedCountryCode && !/^\+?\d{1,4}$/.test(trimmedCountryCode)) {
      this.error.set('Default country code must be 1 to 4 digits (e.g. +91).');
      return;
    }

    this.saving.set(true);

    const payload = {
      phone: trimmedPhone,
      ...(trimmedCountryCode ? { defaultCountryCode: trimmedCountryCode } : {}),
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
        this.error.set(this.formatApiError(err));
        this.saving.set(false);
      },
    });
  }

  private formatApiError(err: unknown): string {
    const apiErr = (
      err as {
        error?: {
          error?: {
            message?: string;
            details?: Array<{ field?: string; message?: string }>;
          };
        };
      } | null
    )?.error?.error;

    if (Array.isArray(apiErr?.details) && apiErr.details.length > 0) {
      const fieldMessages = apiErr.details
        .map((d) => (d.field ? `${d.field}: ${d.message ?? 'Invalid value'}` : d.message))
        .filter((m): m is string => Boolean(m));
      if (fieldMessages.length > 0) {
        return fieldMessages.join(' | ');
      }
    }
    return apiErr?.message ?? 'Failed to save contact';
  }
}
