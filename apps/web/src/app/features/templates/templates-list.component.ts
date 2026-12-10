import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { MessageTemplateDto, TemplateSyncResultDto } from '@whatsapp-saas/shared-types';
import { MetaSetupService, type ConnectedWaba } from '../meta-setup/meta-setup.service';
import { TemplatesApiService } from './templates.service';

@Component({
  selector: 'app-templates-list',
  standalone: true,
  imports: [FormsModule],
  template: `
    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
      <div>
        <h1 class="h3 mb-1">WhatsApp Templates</h1>
        <p class="text-muted mb-0">
          Sync and view your approved, waiting, rejected, and paused WhatsApp message templates.
        </p>
      </div>
      <div class="d-flex flex-wrap gap-2 align-items-center">
        @if (wabas().length > 0) {
          <select
            class="form-select form-select-sm"
            style="width: auto"
            [(ngModel)]="selectedWabaId"
          >
            @for (w of wabas(); track w.id) {
              <option [value]="w.id">{{ w.displayName }} ({{ w.metaWabaId }})</option>
            }
          </select>
        }
        <button
          type="button"
          class="btn btn-success btn-sm"
          [disabled]="syncing() || wabas().length === 0"
          (click)="syncTemplates()"
        >
          <i class="fa-solid fa-rotate me-1"></i>
          {{ syncing() ? 'Syncing...' : 'Sync from Meta' }}
        </button>
      </div>
    </div>

    @if (error()) {
      <div class="alert alert-danger" role="alert">{{ error() }}</div>
    }
    @if (syncResult()) {
      <div class="alert alert-success" role="alert">
        Synced {{ syncResult()!.fetchedCount }} template(s) across
        {{ syncResult()!.pagesFetched }} page(s) ({{ syncResult()!.createdCount }} created,
        {{ syncResult()!.updatedCount }} updated).
      </div>
    }

    <div class="card border-0 shadow-sm mb-3">
      <div class="card-body">
        <div class="row g-2 align-items-end">
          <div class="col-12 col-md-4">
            <label class="form-label small text-muted mb-1">Search Name</label>
            <input
              type="text"
              class="form-control"
              placeholder="hello_world"
              [(ngModel)]="search"
              (keyup.enter)="loadTemplates()"
            />
          </div>
          <div class="col-4 col-md-2">
            <label class="form-label small text-muted mb-1">Language</label>
            <input
              type="text"
              class="form-control"
              placeholder="en_US"
              [(ngModel)]="languageFilter"
              (keyup.enter)="loadTemplates()"
            />
          </div>
          <div class="col-4 col-md-3">
            <label class="form-label small text-muted mb-1">Category</label>
            <select class="form-select" [(ngModel)]="categoryFilter" (change)="loadTemplates()">
              <option value="">All Categories</option>
              <option value="UTILITY">UTILITY</option>
              <option value="MARKETING">MARKETING</option>
              <option value="AUTHENTICATION">AUTHENTICATION</option>
            </select>
          </div>
          <div class="col-4 col-md-3">
            <label class="form-label small text-muted mb-1">Status</label>
            <select class="form-select" [(ngModel)]="statusFilter" (change)="loadTemplates()">
              <option value="">All Statuses</option>
              <option value="APPROVED">Approved</option>
              <option value="PENDING">Waiting</option>
              <option value="REJECTED">Rejected</option>
              <option value="PAUSED">Paused</option>
              <option value="DISABLED">Turned Off</option>
            </select>
          </div>
        </div>
      </div>
    </div>

    @if (loading()) {
      <div class="card border-0 shadow-sm">
        <div class="card-body text-center py-5 text-muted">Loading templates...</div>
      </div>
    } @else if (templates().length === 0) {
      <div class="card border-0 shadow-sm">
        <div class="card-body text-center py-5">
          <i class="fa-solid fa-file-lines fa-2x text-muted mb-2"></i>
          <h2 class="h5">No templates synced yet</h2>
          <p class="text-muted mb-0">
            Connect a WhatsApp Business Account in Meta Setup and click
            <strong>Sync from Meta</strong>.
          </p>
        </div>
      </div>
    } @else {
      <div class="card border-0 shadow-sm">
        <div class="table-responsive">
          <table class="table table-hover align-middle mb-0">
            <thead class="table-light">
              <tr>
                <th>Template</th>
                <th>Language</th>
                <th>Category</th>
                <th>Status</th>
                <th>Last Synced</th>
              </tr>
            </thead>
            <tbody>
              @for (tpl of templates(); track tpl.id) {
                <tr>
                  <td>
                    <div class="fw-semibold">{{ tpl.name }}</div>
                    <div class="small text-muted">WABA: {{ tpl.wabaDisplayName }}</div>
                  </td>
                  <td>
                    <code>{{ tpl.language }}</code>
                  </td>
                  <td>{{ tpl.category }}</td>
                  <td>
                    <span
                      class="badge"
                      [class.bg-success]="tpl.status === 'APPROVED'"
                      [class.bg-warning]="tpl.status === 'PENDING' || tpl.status === 'PAUSED'"
                      [class.bg-danger]="tpl.status === 'REJECTED' || tpl.status === 'DISABLED'"
                      [class.bg-secondary]="tpl.status === 'DRAFT'"
                    >
                      {{ tpl.status }}
                    </span>
                  </td>
                  <td class="small text-muted">{{ tpl.lastSyncedAt || '—' }}</td>
                </tr>
              }
            </tbody>
          </table>
        </div>
      </div>
    }
  `,
})
export class TemplatesListComponent implements OnInit {
  private readonly templatesApi = inject(TemplatesApiService);
  private readonly metaSetupApi = inject(MetaSetupService);

  readonly templates = signal<MessageTemplateDto[]>([]);
  readonly wabas = signal<ConnectedWaba[]>([]);
  readonly loading = signal(false);
  readonly syncing = signal(false);
  readonly error = signal<string | null>(null);
  readonly syncResult = signal<TemplateSyncResultDto | null>(null);

  selectedWabaId = '';
  search = '';
  languageFilter = '';
  categoryFilter = '';
  statusFilter = '';

  ngOnInit(): void {
    this.metaSetupApi.listAssets().subscribe({
      next: (assets) => {
        this.wabas.set(assets);
        if (assets.length > 0 && !this.selectedWabaId) {
          this.selectedWabaId = assets[0]!.id;
        }
      },
    });
    this.loadTemplates();
  }

  loadTemplates(): void {
    this.loading.set(true);
    this.error.set(null);
    this.templatesApi
      .list({
        search: this.search.trim() || undefined,
        language: this.languageFilter.trim() || undefined,
        category: this.categoryFilter || undefined,
        status: this.statusFilter || undefined,
      })
      .subscribe({
        next: (res) => {
          this.templates.set(res.items);
          this.loading.set(false);
        },
        error: (err) => {
          this.error.set(err?.error?.error?.message ?? 'Failed to load templates');
          this.loading.set(false);
        },
      });
  }

  syncTemplates(): void {
    this.syncing.set(true);
    this.error.set(null);
    this.syncResult.set(null);
    this.templatesApi.sync(this.selectedWabaId || undefined).subscribe({
      next: (res) => {
        this.syncResult.set(res);
        this.syncing.set(false);
        this.loadTemplates();
      },
      error: (err) => {
        this.error.set(err?.error?.error?.message ?? 'Failed to sync templates from Meta');
        this.syncing.set(false);
      },
    });
  }
}
