import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { map, Observable } from 'rxjs';
import type {
  MembershipStatus,
  PaginationMeta,
  PlatformTenantMembership,
} from '../platform-admin.models';
import { PlatformAdminService } from '../platform-admin.service';
import { ReasonConfirmModalComponent } from './reason-confirm-modal.component';

interface MembershipActionState {
  membership: PlatformTenantMembership;
  kind: 'SUSPEND' | 'ACTIVATE' | 'REMOVE';
}

@Component({
  selector: 'app-tenant-memberships',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, ReasonConfirmModalComponent],
  template: `
    <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-4">
      <div>
        <a
          [routerLink]="['/platform-admin/tenants', tenantId]"
          class="small text-decoration-none d-inline-block mb-1"
        >
          <i class="fa-solid fa-arrow-left me-1"></i> Back to Tenant Details
        </a>
        <h1 class="h3 mb-0">Tenant Memberships</h1>
      </div>
      <div class="d-flex align-items-center gap-2">
        <select
          class="form-select form-select-sm"
          [ngModel]="statusFilter()"
          (ngModelChange)="onStatusChange($event)"
          aria-label="Filter memberships by status"
        >
          <option value="">All Statuses</option>
          <option value="ACTIVE">ACTIVE</option>
          <option value="SUSPENDED">SUSPENDED</option>
          <option value="INVITED">INVITED</option>
        </select>
      </div>
    </div>

    @if (loading()) {
      <div class="text-center py-5">
        <div class="spinner-border text-success" role="status"></div>
      </div>
    } @else if (errorMessage()) {
      <div class="alert alert-danger" role="alert">{{ errorMessage() }}</div>
    } @else if (memberships().length === 0) {
      <div class="card border-0 shadow-sm">
        <div class="card-body text-center text-muted py-5">
          No memberships found for this filter.
        </div>
      </div>
    } @else {
      <div class="card border-0 shadow-sm">
        <div class="table-responsive">
          <table class="table table-hover align-middle mb-0">
            <thead class="table-light">
              <tr>
                <th>User</th>
                <th>Role</th>
                <th>Status</th>
                <th>Joined</th>
                <th class="text-end">Actions</th>
              </tr>
            </thead>
            <tbody>
              @for (item of memberships(); track item.id) {
                <tr>
                  <td>
                    <div class="fw-semibold">
                      {{ item.user.name }}
                      @if (item.user.isPlatformAdmin) {
                        <span class="badge text-bg-dark ms-1">Platform Admin</span>
                      }
                    </div>
                    <div class="small text-muted">{{ item.user.email }}</div>
                  </td>
                  <td>{{ item.role.name }}</td>
                  <td>
                    <span
                      class="badge"
                      [class.text-bg-success]="item.status === 'ACTIVE'"
                      [class.text-bg-warning]="item.status === 'SUSPENDED'"
                      [class.text-bg-info]="item.status === 'INVITED'"
                    >
                      {{ item.status }}
                    </span>
                  </td>
                  <td class="small text-muted">{{ item.createdAt | date: 'mediumDate' }}</td>
                  <td class="text-end">
                    <div class="btn-group btn-group-sm">
                      @if (item.status === 'ACTIVE') {
                        <button
                          type="button"
                          class="btn btn-outline-warning"
                          (click)="openAction(item, 'SUSPEND')"
                        >
                          Suspend
                        </button>
                      } @else if (item.status === 'SUSPENDED') {
                        <button
                          type="button"
                          class="btn btn-outline-success"
                          (click)="openAction(item, 'ACTIVATE')"
                        >
                          Reactivate
                        </button>
                      }
                      <button
                        type="button"
                        class="btn btn-outline-danger"
                        (click)="openAction(item, 'REMOVE')"
                      >
                        Remove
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
      [open]="actionState() !== null"
      [title]="modalTitle()"
      [description]="modalDescription()"
      [confirmLabel]="modalConfirmLabel()"
      [destructive]="actionState()?.kind !== 'ACTIVATE'"
      [busy]="mutating()"
      [errorMessage]="modalError()"
      (cancelled)="actionState.set(null)"
      (confirmed)="confirmAction($event)"
    />
  `,
})
export class TenantMembershipsComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly service = inject(PlatformAdminService);

  tenantId = '';
  readonly loading = signal(true);
  readonly errorMessage = signal<string | null>(null);
  readonly memberships = signal<PlatformTenantMembership[]>([]);
  readonly pagination = signal<PaginationMeta | null>(null);
  readonly statusFilter = signal<MembershipStatus | ''>('');
  readonly page = signal(1);

  readonly actionState = signal<MembershipActionState | null>(null);
  readonly mutating = signal(false);
  readonly modalError = signal<string | null>(null);

  ngOnInit(): void {
    this.tenantId = this.route.snapshot.paramMap.get('tenantId') ?? '';
    this.loadMemberships();
  }

  onStatusChange(status: MembershipStatus | ''): void {
    this.statusFilter.set(status);
    this.page.set(1);
    this.loadMemberships();
  }

  goToPage(nextPage: number): void {
    this.page.set(nextPage);
    this.loadMemberships();
  }

  loadMemberships(): void {
    this.loading.set(true);
    this.errorMessage.set(null);
    this.service
      .listTenantMemberships(this.tenantId, {
        page: this.page(),
        pageSize: 20,
        status: this.statusFilter(),
      })
      .subscribe({
        next: (res) => {
          this.memberships.set(res.items);
          this.pagination.set(res.pagination);
          this.loading.set(false);
        },
        error: (err: unknown) => {
          this.loading.set(false);
          this.errorMessage.set(
            err instanceof HttpErrorResponse
              ? String(err.error?.error?.message ?? 'Failed to load memberships.')
              : 'Failed to load memberships.',
          );
        },
      });
  }

  openAction(membership: PlatformTenantMembership, kind: MembershipActionState['kind']): void {
    this.modalError.set(null);
    this.actionState.set({ membership, kind });
  }

  modalTitle(): string {
    const kind = this.actionState()?.kind;
    if (kind === 'SUSPEND') return 'Suspend Membership';
    if (kind === 'ACTIVATE') return 'Reactivate Membership';
    return 'Remove Membership';
  }

  modalDescription(): string {
    const current = this.actionState();
    if (!current) return '';
    return `Action for ${current.membership.user.email} (${current.membership.role.name}).`;
  }

  modalConfirmLabel(): string {
    const kind = this.actionState()?.kind;
    if (kind === 'SUSPEND') return 'Suspend Member';
    if (kind === 'ACTIVATE') return 'Reactivate Member';
    return 'Remove Member';
  }

  confirmAction(reason: string): void {
    const current = this.actionState();
    if (!current || this.mutating()) return;

    this.mutating.set(true);
    this.modalError.set(null);

    const request$: Observable<void> =
      current.kind === 'REMOVE'
        ? this.service
            .removeMembership(this.tenantId, current.membership.id, reason)
            .pipe(map(() => void 0))
        : this.service
            .updateMembershipStatus(
              this.tenantId,
              current.membership.id,
              current.kind === 'SUSPEND' ? 'SUSPENDED' : 'ACTIVE',
              reason,
            )
            .pipe(map(() => void 0));

    request$.subscribe({
      next: () => {
        this.mutating.set(false);
        this.actionState.set(null);
        this.loadMemberships();
      },
      error: (err: unknown) => {
        this.mutating.set(false);
        this.modalError.set(
          err instanceof HttpErrorResponse
            ? String(err.error?.error?.message ?? 'Membership action failed.')
            : 'Membership action failed.',
        );
      },
    });
  }
}
