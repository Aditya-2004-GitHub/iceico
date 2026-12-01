import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, OnInit, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import type { PlatformTenantDetail } from '../platform-admin.models';
import { PlatformAdminService } from '../platform-admin.service';
import { ReasonConfirmModalComponent } from './reason-confirm-modal.component';

@Component({
  selector: 'app-tenant-detail',
  standalone: true,
  imports: [CommonModule, RouterLink, ReasonConfirmModalComponent],
  template: `
    <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-4">
      <div>
        <a
          routerLink="/platform-admin/tenants"
          class="small text-decoration-none d-inline-block mb-1"
        >
          <i class="fa-solid fa-arrow-left me-1"></i> Back to Tenants
        </a>
        <h1 class="h3 mb-0">{{ tenant()?.name ?? 'Tenant Details' }}</h1>
      </div>
      @if (tenant(); as item) {
        <div class="d-flex gap-2">
          <a
            [routerLink]="['/platform-admin/tenants', item.id, 'memberships']"
            class="btn btn-outline-secondary btn-sm"
          >
            <i class="fa-solid fa-users me-1"></i>
            Manage Memberships ({{ item.membershipStats.total }})
          </a>
          @if (item.status === 'ACTIVE') {
            <button
              type="button"
              class="btn btn-danger btn-sm"
              (click)="openStatusModal('SUSPENDED')"
            >
              Suspend Tenant
            </button>
          } @else if (item.status === 'SUSPENDED') {
            <button
              type="button"
              class="btn btn-success btn-sm"
              (click)="openStatusModal('ACTIVE')"
            >
              Reactivate Tenant
            </button>
          }
        </div>
      }
    </div>

    @if (loading()) {
      <div class="text-center py-5">
        <div class="spinner-border text-success" role="status"></div>
      </div>
    } @else if (errorMessage()) {
      <div class="alert alert-danger" role="alert">{{ errorMessage() }}</div>
    } @else if (tenant(); as item) {
      <div class="row g-3">
        <div class="col-lg-6">
          <div class="card border-0 shadow-sm h-100">
            <div class="card-header bg-white fw-semibold">Tenant Profile</div>
            <div class="card-body">
              <dl class="row mb-0 small">
                <dt class="col-sm-4 text-muted">Tenant ID</dt>
                <dd class="col-sm-8">
                  <code>{{ item.id }}</code>
                </dd>
                <dt class="col-sm-4 text-muted">Slug</dt>
                <dd class="col-sm-8">
                  <code>{{ item.slug }}</code>
                </dd>
                <dt class="col-sm-4 text-muted">Status</dt>
                <dd class="col-sm-8">
                  <span
                    class="badge"
                    [class.text-bg-success]="item.status === 'ACTIVE'"
                    [class.text-bg-warning]="item.status === 'SUSPENDED'"
                    [class.text-bg-secondary]="item.status === 'DELETED'"
                  >
                    {{ item.status }}
                  </span>
                </dd>
                <dt class="col-sm-4 text-muted">Timezone</dt>
                <dd class="col-sm-8">{{ item.timezone }}</dd>
                <dt class="col-sm-4 text-muted">Plan</dt>
                <dd class="col-sm-8">{{ item.plan?.name ?? 'Default' }}</dd>
                <dt class="col-sm-4 text-muted">Created</dt>
                <dd class="col-sm-8">{{ item.createdAt | date: 'medium' }}</dd>
              </dl>
            </div>
          </div>
        </div>

        <div class="col-lg-6">
          <div class="card border-0 shadow-sm mb-3">
            <div class="card-header bg-white fw-semibold">Membership Summary</div>
            <div class="card-body d-flex justify-content-around text-center">
              <div>
                <div class="fs-4 fw-bold">{{ item.membershipStats.total }}</div>
                <div class="small text-muted">Total</div>
              </div>
              <div>
                <div class="fs-4 fw-bold text-success">{{ item.membershipStats.active }}</div>
                <div class="small text-muted">Active</div>
              </div>
              <div>
                <div class="fs-4 fw-bold text-warning">{{ item.membershipStats.suspended }}</div>
                <div class="small text-muted">Suspended</div>
              </div>
              <div>
                <div class="fs-4 fw-bold text-info">{{ item.membershipStats.invited }}</div>
                <div class="small text-muted">Invited</div>
              </div>
            </div>
          </div>

          <div class="card border-0 shadow-sm">
            <div class="card-header bg-white fw-semibold">Subscription & Usage Summary</div>
            <div class="card-body small">
              @if (item.subscription; as sub) {
                <p class="mb-2">
                  <strong>{{ sub.plan.name }}</strong> ({{ sub.status }}) via {{ sub.provider }}
                </p>
                <p class="text-muted mb-0">
                  Period: {{ sub.periodStart | date: 'mediumDate' }} -
                  {{ sub.periodEnd | date: 'mediumDate' }}
                </p>
              } @else {
                <p class="text-muted mb-2">No active subscription record.</p>
              }
              @if (item.usageSummary.length > 0) {
                <hr />
                <ul class="list-unstyled mb-0">
                  @for (u of item.usageSummary; track u.metric + u.periodStart) {
                    <li class="d-flex justify-content-between">
                      <span>{{ u.metric }}</span>
                      <strong>{{ u.quantity }}</strong>
                    </li>
                  }
                </ul>
              }
            </div>
          </div>
        </div>
      </div>
    }

    <app-reason-confirm-modal
      [open]="pendingStatus() !== null"
      [title]="pendingStatus() === 'SUSPENDED' ? 'Suspend Tenant' : 'Reactivate Tenant'"
      [description]="
        'Provide an audit reason to transition tenant status to ' + (pendingStatus() ?? '') + '.'
      "
      [confirmLabel]="pendingStatus() === 'SUSPENDED' ? 'Suspend Tenant' : 'Reactivate Tenant'"
      [destructive]="pendingStatus() === 'SUSPENDED'"
      [busy]="mutating()"
      [errorMessage]="modalError()"
      (cancelled)="pendingStatus.set(null)"
      (confirmed)="confirmStatusChange($event)"
    />
  `,
})
export class TenantDetailComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly service = inject(PlatformAdminService);

  readonly loading = signal(true);
  readonly errorMessage = signal<string | null>(null);
  readonly tenant = signal<PlatformTenantDetail | null>(null);
  readonly pendingStatus = signal<'ACTIVE' | 'SUSPENDED' | null>(null);
  readonly mutating = signal(false);
  readonly modalError = signal<string | null>(null);

  private tenantId = '';

  ngOnInit(): void {
    this.tenantId = this.route.snapshot.paramMap.get('tenantId') ?? '';
    this.loadDetails();
  }

  loadDetails(): void {
    this.loading.set(true);
    this.errorMessage.set(null);
    this.service.getTenantDetails(this.tenantId).subscribe({
      next: (data) => {
        this.tenant.set(data);
        this.loading.set(false);
      },
      error: (err: unknown) => {
        this.loading.set(false);
        this.errorMessage.set(
          err instanceof HttpErrorResponse
            ? String(err.error?.error?.message ?? 'Failed to load tenant details.')
            : 'Failed to load tenant details.',
        );
      },
    });
  }

  openStatusModal(status: 'ACTIVE' | 'SUSPENDED'): void {
    this.modalError.set(null);
    this.pendingStatus.set(status);
  }

  confirmStatusChange(reason: string): void {
    const nextStatus = this.pendingStatus();
    if (!nextStatus || this.mutating()) {
      return;
    }
    this.mutating.set(true);
    this.modalError.set(null);
    this.service.updateTenantStatus(this.tenantId, nextStatus, reason).subscribe({
      next: () => {
        this.mutating.set(false);
        this.pendingStatus.set(null);
        this.loadDetails();
      },
      error: (err: unknown) => {
        this.mutating.set(false);
        this.modalError.set(
          err instanceof HttpErrorResponse
            ? String(err.error?.error?.message ?? 'Failed to update tenant status.')
            : 'Failed to update tenant status.',
        );
      },
    });
  }
}
