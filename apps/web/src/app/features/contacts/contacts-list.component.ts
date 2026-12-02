import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import type { ContactDto, ContactGroupDto } from '@whatsapp-saas/shared-types';
import { GroupsApiService } from '../groups/groups.service';
import { ContactsApiService } from './contacts.service';

@Component({
  selector: 'app-contacts-list',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
      <div>
        <h1 class="h3 mb-1">Contacts</h1>
        <p class="text-muted mb-0">
          Manage tenant contacts, consent states, and CSV imports/exports.
        </p>
      </div>
      <div class="d-flex flex-wrap gap-2">
        <button
          type="button"
          class="btn btn-outline-secondary"
          [disabled]="exporting()"
          (click)="exportCsv()"
        >
          <i class="fa-solid fa-file-export me-1"></i>
          {{ exporting() ? 'Exporting...' : 'Export CSV' }}
        </button>
        <a routerLink="/contacts/import" class="btn btn-outline-success">
          <i class="fa-solid fa-file-import me-1"></i>
          Import CSV
        </a>
        <a routerLink="/contacts/new" class="btn btn-success">
          <i class="fa-solid fa-plus me-1"></i>
          New Contact
        </a>
      </div>
    </div>

    <div class="card border-0 shadow-sm mb-3">
      <div class="card-body">
        <div class="row g-2 align-items-end">
          <div class="col-12 col-md-4">
            <label class="form-label small text-muted mb-1">Search</label>
            <input
              type="text"
              class="form-control"
              placeholder="Name, +E.164 phone, or email"
              [(ngModel)]="search"
              (keyup.enter)="applyFilters()"
            />
          </div>
          <div class="col-6 col-md-2">
            <label class="form-label small text-muted mb-1">Status</label>
            <select class="form-select" [(ngModel)]="statusFilter" (change)="applyFilters()">
              <option value="active">Active</option>
              <option value="archived">Archived</option>
              <option value="all">All</option>
            </select>
          </div>
          <div class="col-6 col-md-2">
            <label class="form-label small text-muted mb-1">Consent</label>
            <select class="form-select" [(ngModel)]="consentFilter" (change)="applyFilters()">
              <option value="">All</option>
              <option value="UNKNOWN">Unknown</option>
              <option value="OPTED_IN">Opted In</option>
              <option value="OPTED_OUT">Opted Out</option>
            </select>
          </div>
          <div class="col-8 col-md-3">
            <label class="form-label small text-muted mb-1">Group</label>
            <select class="form-select" [(ngModel)]="groupFilter" (change)="applyFilters()">
              <option value="">All Groups</option>
              @for (grp of groups(); track grp.id) {
                <option [value]="grp.id">{{ grp.name }}</option>
              }
            </select>
          </div>
          <div class="col-4 col-md-1">
            <button type="button" class="btn btn-dark w-100" (click)="applyFilters()">
              <i class="fa-solid fa-magnifying-glass"></i>
            </button>
          </div>
        </div>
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
        <div class="card-body text-center py-5 text-muted">
          <div class="spinner-border spinner-border-sm me-2" role="status"></div>
          Loading contacts...
        </div>
      </div>
    } @else if (contacts().length === 0) {
      <div class="card border-0 shadow-sm">
        <div class="card-body text-center py-5">
          <i class="fa-solid fa-address-book fa-2x text-muted mb-2"></i>
          <h2 class="h5">No contacts found</h2>
          <p class="text-muted mb-3">Create a contact or import a CSV to get started.</p>
          <a routerLink="/contacts/new" class="btn btn-success btn-sm">Add First Contact</a>
        </div>
      </div>
    } @else {
      <div class="card border-0 shadow-sm">
        <div class="table-responsive">
          <table class="table table-hover align-middle mb-0">
            <thead class="table-light">
              <tr>
                <th>Name</th>
                <th>Phone (E.164)</th>
                <th>Consent</th>
                <th>Groups</th>
                <th>Status</th>
                <th class="text-end">Actions</th>
              </tr>
            </thead>
            <tbody>
              @for (contact of contacts(); track contact.id) {
                <tr>
                  <td>
                    <a
                      [routerLink]="['/contacts', contact.id]"
                      class="fw-semibold text-decoration-none"
                    >
                      {{ contact.name || 'Unnamed Contact' }}
                    </a>
                    @if (contact.email) {
                      <div class="small text-muted">{{ contact.email }}</div>
                    }
                  </td>
                  <td>
                    <code>{{ contact.phoneE164 }}</code>
                  </td>
                  <td>
                    <span
                      class="badge"
                      [class.bg-success]="contact.consentStatus === 'OPTED_IN'"
                      [class.bg-danger]="contact.consentStatus === 'OPTED_OUT'"
                      [class.bg-secondary]="contact.consentStatus === 'UNKNOWN'"
                    >
                      {{ contact.consentStatus }}
                    </span>
                  </td>
                  <td>
                    @for (grp of contact.groups; track grp.id) {
                      <span class="badge bg-light text-dark border me-1">{{ grp.name }}</span>
                    }
                  </td>
                  <td>
                    <span
                      class="badge"
                      [class.bg-primary-subtle]="!contact.archived"
                      [class.text-primary]="!contact.archived"
                      [class.bg-warning-subtle]="contact.archived"
                      [class.text-warning]="contact.archived"
                    >
                      {{ contact.archived ? 'Archived' : 'Active' }}
                    </span>
                  </td>
                  <td class="text-end">
                    <div class="btn-group btn-group-sm">
                      <a [routerLink]="['/contacts', contact.id]" class="btn btn-outline-secondary">
                        Details
                      </a>
                      <a
                        [routerLink]="['/contacts', contact.id, 'edit']"
                        class="btn btn-outline-primary"
                      >
                        Edit
                      </a>
                      @if (!contact.archived) {
                        <button
                          type="button"
                          class="btn btn-outline-warning"
                          (click)="toggleArchive(contact, true)"
                        >
                          Archive
                        </button>
                      } @else {
                        <button
                          type="button"
                          class="btn btn-outline-success"
                          (click)="toggleArchive(contact, false)"
                        >
                          Restore
                        </button>
                      }
                    </div>
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>
        <div
          class="card-footer bg-white d-flex justify-content-between align-items-center small text-muted"
        >
          <span>Total: {{ total() }} contacts</span>
          <div class="btn-group btn-group-sm">
            <button
              type="button"
              class="btn btn-outline-secondary"
              [disabled]="page() <= 1"
              (click)="goToPage(page() - 1)"
            >
              Prev
            </button>
            <span class="btn btn-outline-secondary disabled">
              Page {{ page() }} / {{ totalPages() }}
            </span>
            <button
              type="button"
              class="btn btn-outline-secondary"
              [disabled]="page() >= totalPages()"
              (click)="goToPage(page() + 1)"
            >
              Next
            </button>
          </div>
        </div>
      </div>
    }
  `,
})
export class ContactsListComponent implements OnInit {
  private readonly contactsApi = inject(ContactsApiService);
  private readonly groupsApi = inject(GroupsApiService);

  readonly contacts = signal<ContactDto[]>([]);
  readonly groups = signal<ContactGroupDto[]>([]);
  readonly loading = signal(false);
  readonly exporting = signal(false);
  readonly error = signal<string | null>(null);
  readonly success = signal<string | null>(null);
  readonly page = signal(1);
  readonly total = signal(0);
  readonly totalPages = signal(1);

  search = '';
  statusFilter: 'active' | 'archived' | 'all' = 'active';
  consentFilter = '';
  groupFilter = '';

  ngOnInit(): void {
    this.groupsApi.list({ pageSize: 100, status: 'active' }).subscribe({
      next: (res) => this.groups.set(res.items),
    });
    this.loadContacts();
  }

  applyFilters(): void {
    this.page.set(1);
    this.loadContacts();
  }

  goToPage(nextPage: number): void {
    this.page.set(nextPage);
    this.loadContacts();
  }

  loadContacts(): void {
    this.loading.set(true);
    this.error.set(null);

    this.contactsApi
      .list({
        page: this.page(),
        pageSize: 20,
        search: this.search.trim() || undefined,
        status: this.statusFilter,
        consentStatus: this.consentFilter || undefined,
        groupId: this.groupFilter || undefined,
      })
      .subscribe({
        next: (res) => {
          this.contacts.set(res.items);
          this.total.set(res.total);
          this.totalPages.set(res.totalPages);
          this.loading.set(false);
        },
        error: (err) => {
          this.error.set(err?.error?.error?.message ?? 'Failed to load contacts');
          this.loading.set(false);
        },
      });
  }

  toggleArchive(contact: ContactDto, archive: boolean): void {
    this.error.set(null);
    this.success.set(null);
    const req$ = archive
      ? this.contactsApi.archive(contact.id)
      : this.contactsApi.restore(contact.id);

    req$.subscribe({
      next: () => {
        this.success.set(archive ? 'Contact archived.' : 'Contact restored.');
        this.loadContacts();
      },
      error: (err) => {
        this.error.set(err?.error?.error?.message ?? 'Failed to update contact status');
      },
    });
  }

  exportCsv(): void {
    this.exporting.set(true);
    this.error.set(null);
    this.contactsApi.exportCsv(this.statusFilter).subscribe({
      next: (csvText) => {
        const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'contacts-export.csv';
        anchor.click();
        URL.revokeObjectURL(url);
        this.exporting.set(false);
      },
      error: (err) => {
        this.error.set(err?.error?.error?.message ?? 'Failed to export contacts');
        this.exporting.set(false);
      },
    });
  }
}
