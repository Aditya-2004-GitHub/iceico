import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, OnInit, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule } from '@angular/forms';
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
      <a routerLink="/platform-admin" class="btn btn-outline-secondary btn-sm">
        <i class="fa-solid fa-arrow-left me-1"></i>
        Summary
      </a>
    </div>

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
                          class="btn btn-outline-danger"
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
        modalTarget()?.targetStatus === 'SUSPENDED' ? 'Turn Off Business' : 'Turn On Business'
      "
      [description]="
        modalTarget()
          ? 'Please enter a reason to ' +
            (modalTarget()!.targetStatus === 'SUSPENDED' ? 'turn off' : 'turn on') +
            ' ' +
            modalTarget()!.tenant.name +
            '.'
          : ''
      "
      [confirmLabel]="
        modalTarget()?.targetStatus === 'SUSPENDED' ? 'Turn Off Business' : 'Turn On Business'
      "
      [destructive]="modalTarget()?.targetStatus === 'SUSPENDED'"
      [busy]="mutating()"
      [errorMessage]="modalError()"
      (cancelled)="closeModal()"
      (confirmed)="confirmStatusChange($event)"
    />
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
    targetStatus: 'ACTIVE' | 'SUSPENDED';
  } | null>(null);
  readonly mutating = signal(false);
  readonly modalError = signal<string | null>(null);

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
}
