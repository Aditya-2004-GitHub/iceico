import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, OnInit, signal } from '@angular/core';
import { FormBuilder, FormsModule, ReactiveFormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { formatStatusLabel, toSimpleUserError } from '../../core/config/app-copy.constants';
import { IstDatePipe } from '../../shared/pipes/ist-date.pipe';
import type { PaginationMeta, PlatformTenantSummary, TenantStatus } from '../platform-admin.models';
import { PlatformAdminService } from '../platform-admin.service';
import { ReasonConfirmModalComponent } from './reason-confirm-modal.component';

@Component({
  selector: 'app-tenants-list',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    ReactiveFormsModule,
    RouterLink,
    ReasonConfirmModalComponent,
    IstDatePipe,
  ],
  template: `
    <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-4">
      <div>
        <h1 class="h3 mb-1">
          <i class="fa-solid fa-building text-success me-2"></i>
          Manage Businesses
        </h1>
        <p class="text-muted mb-0">
          Search, filter, view details, and turn business workspaces on or off.
        </p>
      </div>
      <div class="d-flex align-items-center gap-2">
        <button type="button" class="btn btn-success btn-sm" (click)="openCreateModal()">
          <i class="fa-solid fa-plus me-1"></i>
          New Business Workspace
        </button>
        <a routerLink="/platform-admin" class="btn btn-outline-secondary btn-sm">
          <i class="fa-solid fa-arrow-left me-1"></i>
          Summary
        </a>
      </div>
    </div>

    @if (successMessage()) {
      <div class="alert alert-success py-2 small d-flex justify-content-between align-items-center">
        <span>{{ successMessage() }}</span>
        <button
          type="button"
          class="btn-close btn-sm"
          aria-label="Close"
          (click)="successMessage.set(null)"
        ></button>
      </div>
    }

    <div class="card border-0 shadow-sm mb-3">
      <div class="card-body">
        <form [formGroup]="filterForm" (ngSubmit)="applyFilters()" class="row g-2 align-items-end">
          <div class="col-md-4">
            <label for="tenant-search" class="form-label small fw-semibold">Search</label>
            <input
              id="tenant-search"
              type="text"
              class="form-control form-control-sm"
              formControlName="search"
              placeholder="Name, slug, owner email, or tenant UUID..."
            />
          </div>
          <div class="col-md-2">
            <label for="tenant-status" class="form-label small fw-semibold">Status</label>
            <select id="tenant-status" class="form-select form-select-sm" formControlName="status">
              <option value="">All Statuses</option>
              <option value="ACTIVE">Active</option>
              <option value="SUSPENDED">Turned Off</option>
              <option value="DELETED">Deleted</option>
            </select>
          </div>
          <div class="col-md-2">
            <label for="tenant-sort-by" class="form-label small fw-semibold">Sort By</label>
            <select id="tenant-sort-by" class="form-select form-select-sm" formControlName="sortBy">
              <option value="createdAt">Created</option>
              <option value="updatedAt">Updated</option>
              <option value="name">Name</option>
              <option value="status">Status</option>
            </select>
          </div>
          <div class="col-md-2">
            <label for="tenant-sort-order" class="form-label small fw-semibold">Order</label>
            <select
              id="tenant-sort-order"
              class="form-select form-select-sm"
              formControlName="sortOrder"
            >
              <option value="desc">Descending</option>
              <option value="asc">Ascending</option>
            </select>
          </div>
          <div class="col-md-2 d-flex gap-2">
            <button type="submit" class="btn btn-success btn-sm flex-grow-1">Apply</button>
            <button type="button" class="btn btn-outline-secondary btn-sm" (click)="resetFilters()">
              Reset
            </button>
          </div>
        </form>
      </div>
    </div>

    @if (loading()) {
      <div class="text-center py-5">
        <div class="spinner-border text-success" role="status"></div>
        <p class="text-muted small mt-2">Loading businesses...</p>
      </div>
    } @else if (errorMessage()) {
      <div
        class="alert alert-danger d-flex justify-content-between align-items-center"
        role="alert"
      >
        <span><i class="fa-solid fa-triangle-exclamation me-2"></i>{{ errorMessage() }}</span>
        <button type="button" class="btn btn-outline-danger btn-sm" (click)="loadTenants()">
          Try Again
        </button>
      </div>
    } @else if (tenants().length === 0) {
      <div class="card border-0 shadow-sm">
        <div class="card-body text-center text-muted py-5">
          <i class="fa-regular fa-folder-open fs-2 mb-2 d-block"></i>
          No businesses match your search or filters.
        </div>
      </div>
    } @else {
      <div class="card border-0 shadow-sm">
        <div class="table-responsive">
          <table class="table table-hover align-middle mb-0">
            <thead class="table-light">
              <tr>
                <th>Business Workspace</th>
                <th>Business Owner / Primary User</th>
                <th>Status</th>
                <th>Plan</th>
                <th>Members</th>
                <th>Created</th>
                <th class="text-end">Actions</th>
              </tr>
            </thead>
            <tbody>
              @for (tenant of tenants(); track tenant.id) {
                <tr>
                  <td>
                    <div class="fw-semibold">{{ tenant.name }}</div>
                    <div class="small text-muted">
                      <code>{{ tenant.slug }}</code>
                    </div>
                  </td>
                  <td>
                    @if (tenant.members && tenant.members.length > 0) {
                      @let primary = tenant.members[0];
                      <div class="fw-medium">
                        {{ primary.name }}
                        <span class="badge text-bg-light border text-secondary ms-1">
                          {{ primary.roleName }}
                        </span>
                      </div>
                      <div class="small text-muted">{{ primary.email }}</div>
                      @if (tenant.membershipCount > 1) {
                        <a
                          [routerLink]="['/platform-admin/tenants', tenant.id, 'memberships']"
                          class="small text-decoration-none"
                        >
                          +{{ tenant.membershipCount - 1 }} more
                        </a>
                      }
                    } @else {
                      <span class="small text-muted fst-italic">No members</span>
                    }
                  </td>
                  <td>
                    <span
                      class="badge"
                      [class.text-bg-success]="tenant.status === 'ACTIVE'"
                      [class.text-bg-warning]="tenant.status === 'SUSPENDED'"
                      [class.text-bg-secondary]="tenant.status === 'DELETED'"
                    >
                      {{ statusLabel(tenant.status) }}
                    </span>
                  </td>
                  <td>{{ tenant.plan?.name ?? 'Default Plan' }}</td>
                  <td>{{ tenant.membershipCount }}</td>
                  <td class="small text-muted">{{ tenant.createdAt | istDate: 'date' }}</td>
                  <td class="text-end">
                    <div class="btn-group btn-group-sm">
                      <a
                        [routerLink]="['/platform-admin/tenants', tenant.id]"
                        class="btn btn-outline-secondary"
                      >
                        Details
                      </a>
                      <a
                        [routerLink]="['/platform-admin/tenants', tenant.id, 'memberships']"
                        class="btn btn-outline-secondary"
                      >
                        Members
                      </a>
                      @if (tenant.status === 'ACTIVE') {
                        <button
                          type="button"
                          class="btn btn-outline-warning"
                          (click)="openStatusModal(tenant, 'SUSPENDED')"
                        >
                          Turn Off
                        </button>
                      } @else if (tenant.status === 'SUSPENDED') {
                        <button
                          type="button"
                          class="btn btn-outline-success"
                          (click)="openStatusModal(tenant, 'ACTIVE')"
                        >
                          Turn On
                        </button>
                      }
                      <button
                        type="button"
                        class="btn btn-outline-danger"
                        (click)="openDeleteModal(tenant)"
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>

        @if (pagination(); as pageMeta) {
          <div class="card-footer bg-white d-flex justify-content-between align-items-center">
            <span class="small text-muted">
              Page {{ pageMeta.page }} of {{ pageMeta.totalPages }} ({{ pageMeta.totalItems }}
              total)
            </span>
            <div class="btn-group btn-group-sm">
              <button
                type="button"
                class="btn btn-outline-secondary"
                [disabled]="pageMeta.page <= 1"
                (click)="goToPage(pageMeta.page - 1)"
              >
                Previous
              </button>
              <button
                type="button"
                class="btn btn-outline-secondary"
                [disabled]="pageMeta.page >= pageMeta.totalPages"
                (click)="goToPage(pageMeta.page + 1)"
              >
                Next
              </button>
            </div>
          </div>
        }
      </div>
    }

    <app-reason-confirm-modal
      [open]="modalTarget() !== null"
      [title]="
        modalTarget()?.targetStatus === 'DELETE'
          ? 'Delete Business Workspace'
          : modalTarget()?.targetStatus === 'SUSPENDED'
            ? 'Turn Off Business'
            : 'Turn On Business'
      "
      [description]="
        modalTarget()
          ? modalTarget()!.targetStatus === 'DELETE'
            ? 'Permanently delete ' +
              modalTarget()!.tenant.name +
              ' (' +
              modalTarget()!.tenant.slug +
              ') and all its workspace data? This cannot be undone.'
            : 'Please enter a reason to ' +
              (modalTarget()!.targetStatus === 'SUSPENDED' ? 'turn off' : 'turn on') +
              ' ' +
              modalTarget()!.tenant.name +
              '.'
          : ''
      "
      [confirmLabel]="
        modalTarget()?.targetStatus === 'DELETE'
          ? 'Delete Permanently'
          : modalTarget()?.targetStatus === 'SUSPENDED'
            ? 'Turn Off Business'
            : 'Turn On Business'
      "
      [destructive]="modalTarget()?.targetStatus !== 'ACTIVE'"
      [busy]="mutating()"
      [errorMessage]="modalError()"
      (cancelled)="closeModal()"
      (confirmed)="confirmStatusChange($event)"
    />

    @if (showCreateModal()) {
      <div class="modal d-block bg-dark bg-opacity-50" tabindex="-1" role="dialog">
        <div class="modal-dialog modal-dialog-centered">
          <div class="modal-content">
            <div class="modal-header">
              <h5 class="modal-title">New Business Workspace</h5>
              <button
                type="button"
                class="btn-close"
                aria-label="Close"
                [disabled]="creatingBusiness()"
                (click)="closeCreateModal()"
              ></button>
            </div>
            <form (ngSubmit)="submitCreateBusiness()">
              <div class="modal-body">
                <p class="small text-muted">
                  Creates an isolated business workspace with its own contacts, conversations,
                  WhatsApp numbers, templates, and Business Owner.
                </p>
                @if (createError()) {
                  <div class="alert alert-danger py-2 small">{{ createError() }}</div>
                }
                <div class="mb-2">
                  <label for="newBizName" class="form-label small fw-semibold"
                    >Business Name <span class="text-danger">*</span></label
                  >
                  <input
                    id="newBizName"
                    type="text"
                    class="form-control form-control-sm"
                    name="businessName"
                    [(ngModel)]="newBusinessName"
                    (ngModelChange)="onBusinessNameChange($event)"
                    placeholder="UCN India"
                    required
                  />
                </div>
                <div class="row g-2 mb-2">
                  <div class="col-md-6">
                    <label for="newBizSlug" class="form-label small fw-semibold"
                      >Workspace Slug <span class="text-danger">*</span></label
                    >
                    <input
                      id="newBizSlug"
                      type="text"
                      class="form-control form-control-sm"
                      name="slug"
                      [(ngModel)]="newSlug"
                      (ngModelChange)="slugEdited = true"
                      placeholder="ucn-india"
                      required
                    />
                  </div>
                  <div class="col-md-6">
                    <label for="newBizPlan" class="form-label small fw-semibold">Plan</label>
                    <select
                      id="newBizPlan"
                      class="form-select form-select-sm"
                      name="planCode"
                      [(ngModel)]="newPlanCode"
                    >
                      <option value="starter">Starter Plan</option>
                      <option value="growth">Growth Plan</option>
                    </select>
                  </div>
                </div>
                <div class="mb-2">
                  <label for="newBizOwnerName" class="form-label small fw-semibold"
                    >Owner Full Name <span class="text-danger">*</span></label
                  >
                  <input
                    id="newBizOwnerName"
                    type="text"
                    class="form-control form-control-sm"
                    name="ownerName"
                    [(ngModel)]="newOwnerName"
                    placeholder="Rajesh Sharma"
                    required
                  />
                </div>
                <div class="mb-2">
                  <label for="newBizOwnerEmail" class="form-label small fw-semibold"
                    >Owner Email Address <span class="text-danger">*</span></label
                  >
                  <input
                    id="newBizOwnerEmail"
                    type="email"
                    class="form-control form-control-sm"
                    name="ownerEmail"
                    [(ngModel)]="newOwnerEmail"
                    placeholder="owner@ucnindia.com"
                    required
                  />
                </div>
                <div class="mb-2">
                  <label for="newBizReason" class="form-label small fw-semibold"
                    >Audit Reason <span class="text-danger">*</span></label
                  >
                  <input
                    id="newBizReason"
                    type="text"
                    class="form-control form-control-sm"
                    name="reason"
                    [(ngModel)]="newReason"
                    placeholder="Onboarding new business client"
                    required
                  />
                </div>
              </div>
              <div class="modal-footer">
                <button
                  type="button"
                  class="btn btn-outline-secondary btn-sm"
                  [disabled]="creatingBusiness()"
                  (click)="closeCreateModal()"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  class="btn btn-success btn-sm"
                  [disabled]="creatingBusiness()"
                >
                  {{ creatingBusiness() ? 'Creating...' : 'Create Business Workspace' }}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    }
  `,
})
export class TenantsListComponent implements OnInit {
  private readonly fb = inject(FormBuilder);
  private readonly service = inject(PlatformAdminService);

  readonly loading = signal(true);
  readonly errorMessage = signal<string | null>(null);
  readonly tenants = signal<PlatformTenantSummary[]>([]);
  readonly pagination = signal<PaginationMeta | null>(null);
  readonly page = signal(1);

  readonly modalTarget = signal<{
    tenant: PlatformTenantSummary;
    targetStatus: 'ACTIVE' | 'SUSPENDED' | 'DELETE';
  } | null>(null);
  readonly mutating = signal(false);
  readonly modalError = signal<string | null>(null);
  readonly successMessage = signal<string | null>(null);
  readonly showCreateModal = signal(false);
  readonly creatingBusiness = signal(false);
  readonly createError = signal<string | null>(null);

  newBusinessName = '';
  newSlug = '';
  slugEdited = false;
  newPlanCode: 'starter' | 'growth' = 'starter';
  newOwnerName = '';
  newOwnerEmail = '';
  newReason = '';

  readonly filterForm = this.fb.nonNullable.group({
    search: [''],
    status: ['' as TenantStatus | ''],
    sortBy: ['createdAt' as 'createdAt' | 'updatedAt' | 'name' | 'status'],
    sortOrder: ['desc' as 'asc' | 'desc'],
  });

  ngOnInit(): void {
    this.loadTenants();
  }

  applyFilters(): void {
    this.page.set(1);
    this.loadTenants();
  }

  resetFilters(): void {
    this.filterForm.reset({
      search: '',
      status: '',
      sortBy: 'createdAt',
      sortOrder: 'desc',
    });
    this.page.set(1);
    this.loadTenants();
  }

  goToPage(nextPage: number): void {
    this.page.set(nextPage);
    this.loadTenants();
  }

  loadTenants(): void {
    this.loading.set(true);
    this.errorMessage.set(null);
    const filters = this.filterForm.getRawValue();
    this.service
      .listTenants({
        page: this.page(),
        pageSize: 20,
        search: filters.search,
        status: filters.status,
        sortBy: filters.sortBy,
        sortOrder: filters.sortOrder,
      })
      .subscribe({
        next: (res) => {
          this.tenants.set(res.items);
          this.pagination.set(res.pagination);
          this.loading.set(false);
        },
        error: (err: unknown) => {
          this.loading.set(false);
          this.errorMessage.set(
            err instanceof HttpErrorResponse
              ? String(err.error?.error?.message ?? 'Failed to load tenants.')
              : 'Failed to load tenants.',
          );
        },
      });
  }

  openStatusModal(tenant: PlatformTenantSummary, targetStatus: 'ACTIVE' | 'SUSPENDED'): void {
    this.modalError.set(null);
    this.modalTarget.set({ tenant, targetStatus });
  }

  openDeleteModal(tenant: PlatformTenantSummary): void {
    this.modalError.set(null);
    this.modalTarget.set({ tenant, targetStatus: 'DELETE' });
  }

  closeModal(): void {
    if (!this.mutating()) {
      this.modalTarget.set(null);
      this.modalError.set(null);
    }
  }

  confirmStatusChange(reason: string): void {
    const target = this.modalTarget();
    if (!target || this.mutating()) {
      return;
    }

    this.mutating.set(true);
    this.modalError.set(null);

    if (target.targetStatus === 'DELETE') {
      this.service.deleteBusinessWorkspace(target.tenant.id, reason).subscribe({
        next: () => {
          this.mutating.set(false);
          this.modalTarget.set(null);
          this.successMessage.set(
            `Business workspace "${target.tenant.name}" was permanently deleted.`,
          );
          this.loadTenants();
        },
        error: (err: unknown) => {
          this.mutating.set(false);
          this.modalError.set(
            err instanceof HttpErrorResponse
              ? toSimpleUserError(err.error?.error?.message, 'Could not delete business workspace.')
              : 'Could not delete business workspace.',
          );
        },
      });
      return;
    }

    this.service.updateTenantStatus(target.tenant.id, target.targetStatus, reason).subscribe({
      next: () => {
        this.mutating.set(false);
        this.modalTarget.set(null);
        this.loadTenants();
      },
      error: (err: unknown) => {
        this.mutating.set(false);
        this.modalError.set(
          err instanceof HttpErrorResponse
            ? toSimpleUserError(err.error?.error?.message, 'Could not update business status.')
            : 'Could not update business status.',
        );
      },
    });
  }

  statusLabel(status: string): string {
    return formatStatusLabel(status);
  }

  openCreateModal(): void {
    this.createError.set(null);
    this.newBusinessName = '';
    this.newSlug = '';
    this.slugEdited = false;
    this.newPlanCode = 'starter';
    this.newOwnerName = '';
    this.newOwnerEmail = '';
    this.newReason = '';
    this.showCreateModal.set(true);
  }

  closeCreateModal(): void {
    if (!this.creatingBusiness()) {
      this.showCreateModal.set(false);
      this.createError.set(null);
    }
  }

  onBusinessNameChange(name: string): void {
    if (this.slugEdited) return;
    this.newSlug = name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80);
  }

  submitCreateBusiness(): void {
    if (this.creatingBusiness()) return;
    this.creatingBusiness.set(true);
    this.createError.set(null);
    this.service
      .createBusinessWorkspace({
        businessName: this.newBusinessName.trim(),
        slug: this.newSlug.trim(),
        planCode: this.newPlanCode,
        timezone: 'Asia/Kolkata',
        ownerName: this.newOwnerName.trim(),
        ownerEmail: this.newOwnerEmail.trim(),
        reason: this.newReason.trim(),
      })
      .subscribe({
        next: (res) => {
          this.creatingBusiness.set(false);
          this.showCreateModal.set(false);
          const mailNote = res.passwordSetupRequired
            ? ` A password setup email was sent to ${res.owner.email}.`
            : ` Existing user ${res.owner.email} was assigned as owner.`;
          this.successMessage.set(
            `Created isolated workspace "${res.tenant.name}" (${res.tenant.slug}).${mailNote}`,
          );
          this.loadTenants();
        },
        error: (err: unknown) => {
          this.creatingBusiness.set(false);
          this.createError.set(
            err instanceof HttpErrorResponse
              ? toSimpleUserError(err.error?.error?.message, 'Could not create business workspace.')
              : 'Could not create business workspace.',
          );
        },
      });
  }
}
