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
    <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-4">
      <div>
        <h1 class="h3 mb-1">Import Contacts (CSV)</h1>
        <p class="text-muted mb-0">
          Check phone numbers and duplicate contacts before saving. Imported contacts start with
          <strong>Not Confirmed</strong> message permission.
        </p>
      </div>
      <div class="d-flex gap-2">
        <button type="button" class="btn btn-outline-success btn-sm" (click)="downloadSampleCsv()">
          <i class="fa-solid fa-download me-1"></i>
          Download Sample CSV
        </button>
        <a routerLink="/contacts" class="btn btn-outline-secondary btn-sm">Back to Contacts</a>
      </div>
    </div>

    <div class="card border-0 shadow-sm mb-4">
      <div class="card-header bg-white d-flex justify-content-between align-items-center">
        <span class="fw-semibold">
          <i class="fa-solid fa-circle-info text-success me-1"></i>
          CSV Format Guide
        </span>
        <button
          type="button"
          class="btn btn-outline-secondary btn-sm"
          (click)="loadSampleInEditor()"
        >
          Load Sample in Editor
        </button>
      </div>
      <div class="card-body small">
        <p class="mb-2">Your CSV file should have a header row at the top. Supported columns:</p>
        <ul class="mb-2">
          <li>
            <strong>phone</strong> (Required — also accepts <code>phone_e164</code>,
            <code>mobile</code>, or <code>whatsapp</code>): Enter with country code like
            <code>+91 9876543210</code> or a 10-digit Indian number like <code>9876543210</code>
            (uses Default Country Code below).
          </li>
          <li>
            <strong>name</strong> (Optional — also accepts <code>full_name</code>): Customer full
            name.
          </li>
          <li>
            <strong>email</strong> (Optional — also accepts <code>email_address</code>): Customer
            email address.
          </li>
          <li>
            Any extra columns (such as <code>city</code> or <code>branch</code>) are saved as extra
            customer details.
          </li>
        </ul>
        <div class="bg-light border rounded p-2 font-monospace small mb-0">
          phone,name,email<br />
          +91 9876543210,Asha Rao,asha&#64;example.com<br />
          9820011223,Ramesh Patil,ramesh&#64;example.com
        </div>
      </div>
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
            @if (selectedFileName()) {
              <div
                class="alert alert-success py-2 small mb-2 d-flex justify-content-between align-items-center"
              >
                <span>
                  <i class="fa-solid fa-file-csv me-1"></i>
                  File ready: <strong>{{ selectedFileName() }}</strong>
                </span>
                <button
                  type="button"
                  class="btn btn-link btn-sm p-0 text-decoration-none"
                  (click)="showManualPaste.set(!showManualPaste())"
                >
                  {{ showManualPaste() ? 'Hide CSV preview' : 'View / edit CSV text' }}
                </button>
              </div>
            } @else {
              <button
                type="button"
                class="btn btn-link btn-sm p-0 text-decoration-none"
                (click)="showManualPaste.set(!showManualPaste())"
              >
                {{
                  showManualPaste()
                    ? 'Hide manual CSV paste box'
                    : 'No CSV file? Click here to paste CSV text manually'
                }}
              </button>
            }

            @if (showManualPaste()) {
              <label class="form-label mt-2">CSV Content (Optional if file uploaded)</label>
              <textarea
                class="form-control font-monospace"
                rows="6"
                placeholder="phone,name,email&#10;+91 9876543210,Asha Rao,asha@example.com"
                [ngModel]="csvText()"
                (ngModelChange)="csvText.set($event)"
              ></textarea>
            }
          </div>
        </div>

        <div class="mt-3 d-flex gap-2">
          <button
            type="button"
            class="btn btn-outline-primary"
            [disabled]="running() || !csvText().trim()"
            (click)="runImport(true)"
          >
            {{ running() ? 'Validating...' : 'Validate & Preview' }}
          </button>
          <button
            type="button"
            class="btn btn-success"
            [disabled]="running() || !csvText().trim()"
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
  readonly csvText = signal('');
  readonly selectedFileName = signal<string | null>(null);
  readonly showManualPaste = signal(false);

  defaultCountryCode = '+91';
  source = 'csv_import';

  private readonly sampleCsvContent = [
    'phone,name,email',
    '+91 9876543210,Asha Rao,asha@example.com',
    '+91 9820011223,Ramesh Patil,ramesh@example.com',
    '9876501234,Priya Sharma,',
  ].join('\r\n');

  downloadSampleCsv(): void {
    const blob = new Blob([`\uFEFF${this.sampleCsvContent}`], {
      type: 'text/csv;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'contacts-import-sample.csv';
    link.click();
    URL.revokeObjectURL(url);
  }

  loadSampleInEditor(): void {
    this.selectedFileName.set(null);
    this.showManualPaste.set(true);
    this.csvText.set(this.sampleCsvContent);
    this.error.set(null);
    this.success.set(null);
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      this.csvText.set(typeof reader.result === 'string' ? reader.result : '');
      this.selectedFileName.set(file.name);
      this.error.set(null);
      this.success.set(null);
    };
    reader.readAsText(file);
  }

  runImport(dryRun: boolean): void {
    this.running.set(true);
    this.error.set(null);
    this.success.set(null);

    this.contactsApi
      .importCsv({
        csvText: this.csvText(),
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
