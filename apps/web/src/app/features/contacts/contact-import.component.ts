import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import type { ContactImportResultDto } from '@whatsapp-saas/shared-types';
import { ContactsApiService } from './contacts.service';

@Component({
  selector: 'app-contact-import',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="d-flex justify-content-between align-items-center mb-4">
      <div>
        <h1 class="h3 mb-1">Import Contacts (CSV)</h1>
        <p class="text-muted mb-0">
          Validate E.164 phone numbers and duplicates before persisting. Imported contacts always
          start with <strong>UNKNOWN</strong> consent.
        </p>
      </div>
      <a routerLink="/contacts" class="btn btn-outline-secondary btn-sm">Back to Contacts</a>
    </div>

    @if (error()) {
      <div class="alert alert-danger" role="alert">{{ error() }}</div>
    }
    @if (success()) {
      <div class="alert alert-success" role="alert">{{ success() }}</div>
    }

    <div class="card border-0 shadow-sm mb-4">
      <div class="card-body">
        <div class="row g-3">
          <div class="col-12 col-md-4">
            <label class="form-label">Upload CSV File</label>
            <input
              type="file"
              class="form-control"
              accept=".csv,text/csv"
              (change)="onFileSelected($event)"
            />
          </div>
          <div class="col-12 col-md-4">
            <label class="form-label">Default Country Code (optional)</label>
            <input
              type="text"
              class="form-control"
              placeholder="+91"
              [(ngModel)]="defaultCountryCode"
            />
          </div>
          <div class="col-12 col-md-4">
            <label class="form-label">Import Source Tag</label>
            <input type="text" class="form-control" [(ngModel)]="source" />
          </div>
          <div class="col-12">
            <label class="form-label">CSV Content</label>
            <textarea
              class="form-control font-monospace"
              rows="6"
              placeholder="phone,name,email&#10;+919876543210,Asha Rao,asha@example.com"
              [(ngModel)]="csvText"
            ></textarea>
          </div>
        </div>

        <div class="mt-3 d-flex gap-2">
          <button
            type="button"
            class="btn btn-outline-primary"
            [disabled]="running() || !csvText.trim()"
            (click)="runImport(true)"
          >
            {{ running() ? 'Validating...' : 'Validate & Preview' }}
          </button>
          <button
            type="button"
            class="btn btn-success"
            [disabled]="running() || !csvText.trim()"
            (click)="runImport(false)"
          >
            {{ running() ? 'Importing...' : 'Import Valid Contacts' }}
          </button>
        </div>
      </div>
    </div>

    @if (result()) {
      <div class="card border-0 shadow-sm mb-4">
        <div class="card-header bg-white fw-semibold">
          {{ result()!.dryRun ? 'Validation Preview' : 'Import Summary' }}
        </div>
        <div class="card-body">
          <div class="row g-2 text-center mb-3">
            <div class="col">
              <div class="border rounded p-2">
                <div class="small text-muted">Total Rows</div>
                <div class="h5 mb-0">{{ result()!.totalRows }}</div>
              </div>
            </div>
            <div class="col">
              <div class="border rounded p-2">
                <div class="small text-muted">Ready / Valid</div>
                <div class="h5 mb-0 text-success">{{ result()!.validRows }}</div>
              </div>
            </div>
            <div class="col">
              <div class="border rounded p-2">
                <div class="small text-muted">Created</div>
                <div class="h5 mb-0 text-primary">{{ result()!.createdCount }}</div>
              </div>
            </div>
            <div class="col">
              <div class="border rounded p-2">
                <div class="small text-muted">Duplicates</div>
                <div class="h5 mb-0 text-warning">
                  {{ result()!.duplicateInFileCount + result()!.duplicateExistingCount }}
                </div>
              </div>
            </div>
            <div class="col">
              <div class="border rounded p-2">
                <div class="small text-muted">Errors</div>
                <div class="h5 mb-0 text-danger">{{ result()!.errorCount }}</div>
              </div>
            </div>
          </div>

          @if (result()!.errors.length > 0) {
            <h3 class="h6 text-danger">Validation Errors</h3>
            <ul class="list-group mb-3">
              @for (errItem of result()!.errors; track errItem.row) {
                <li class="list-group-item list-group-item-danger small">
                  Row {{ errItem.row }} ({{ errItem.phone || 'empty' }}): {{ errItem.message }}
                </li>
              }
            </ul>
          }

          @if (result()!.preview.length > 0) {
            <div class="table-responsive">
              <table class="table table-sm align-middle mb-0">
                <thead class="table-light">
                  <tr>
                    <th>Row</th>
                    <th>Phone</th>
                    <th>Name</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  @for (row of result()!.preview; track row.row) {
                    <tr>
                      <td>{{ row.row }}</td>
                      <td>
                        <code>{{ row.phoneE164 }}</code>
                      </td>
                      <td>{{ row.name || '—' }}</td>
                      <td>
                        <span
                          class="badge"
                          [class.bg-success]="row.status === 'ready'"
                          [class.bg-warning]="
                            row.status === 'duplicate_in_file' ||
                            row.status === 'duplicate_existing'
                          "
                          [class.bg-danger]="row.status === 'invalid'"
                        >
                          {{ row.status }}
                        </span>
                      </td>
                    </tr>
                  }
                </tbody>
              </table>
            </div>
          }
        </div>
      </div>
    }
  `,
})
export class ContactImportComponent {
  private readonly contactsApi = inject(ContactsApiService);

  readonly running = signal(false);
  readonly error = signal<string | null>(null);
  readonly success = signal<string | null>(null);
  readonly result = signal<ContactImportResultDto | null>(null);

  csvText = '';
  defaultCountryCode = '+91';
  source = 'csv_import';

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      this.csvText = typeof reader.result === 'string' ? reader.result : '';
    };
    reader.readAsText(file);
  }

  runImport(dryRun: boolean): void {
    this.running.set(true);
    this.error.set(null);
    this.success.set(null);

    this.contactsApi
      .importCsv({
        csvText: this.csvText,
        defaultCountryCode: this.defaultCountryCode.trim() || undefined,
        dryRun,
        source: this.source.trim() || 'csv_import',
      })
      .subscribe({
        next: (res) => {
          this.result.set(res);
          if (!dryRun) {
            this.success.set(`Imported ${res.createdCount} contact(s) with UNKNOWN consent.`);
          }
          this.running.set(false);
        },
        error: (err) => {
          this.error.set(err?.error?.error?.message ?? 'CSV import failed');
          this.running.set(false);
        },
      });
  }
}
