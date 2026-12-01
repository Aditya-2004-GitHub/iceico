import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, OnInit, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { PlatformAdminOverview } from '../platform-admin.models';
import { PlatformAdminService } from '../platform-admin.service';

@Component({
  selector: 'app-platform-admin-overview',
  standalone: true,
  imports: [CommonModule, RouterLink],
  template: `
    <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-4">
      <div>
        <h1 class="h3 mb-1">
          <i class="fa-solid fa-shield-halved text-success me-2"></i>
          Platform Administration
        </h1>
        <p class="text-muted mb-0">
          Cross-tenant overview, lifecycle governance, and membership control.
        </p>
      </div>
      <a routerLink="/platform-admin/tenants" class="btn btn-success btn-sm">
        <i class="fa-solid fa-building me-1"></i>
        Manage Tenants
      </a>
    </div>

    @if (loading()) {
      <div class="text-center py-5">
        <div class="spinner-border text-success" role="status"></div>
        <p class="text-muted small mt-2">Loading platform metrics...</p>
      </div>
    } @else if (errorMessage()) {
      <div
        class="alert alert-danger d-flex justify-content-between align-items-center"
        role="alert"
      >
        <span><i class="fa-solid fa-triangle-exclamation me-2"></i>{{ errorMessage() }}</span>
        <button type="button" class="btn btn-outline-danger btn-sm" (click)="loadOverview()">
          Retry
        </button>
      </div>
    } @else if (overview(); as data) {
      <div class="row g-3 mb-4">
        <div class="col-md-3 col-sm-6">
          <div class="card border-0 shadow-sm h-100">
            <div class="card-body">
              <div class="text-muted small text-uppercase fw-semibold">Total Tenants</div>
              <div class="fs-2 fw-bold mt-1">{{ data.metrics.totalTenants }}</div>
            </div>
          </div>
        </div>
        <div class="col-md-3 col-sm-6">
          <div class="card border-0 shadow-sm h-100">
            <div class="card-body">
              <div class="text-muted small text-uppercase fw-semibold">Active Tenants</div>
              <div class="fs-2 fw-bold text-success mt-1">{{ data.metrics.activeTenants }}</div>
            </div>
          </div>
        </div>
        <div class="col-md-3 col-sm-6">
          <div class="card border-0 shadow-sm h-100">
            <div class="card-body">
              <div class="text-muted small text-uppercase fw-semibold">Suspended Tenants</div>
              <div class="fs-2 fw-bold text-warning mt-1">{{ data.metrics.suspendedTenants }}</div>
            </div>
          </div>
        </div>
        <div class="col-md-3 col-sm-6">
          <div class="card border-0 shadow-sm h-100">
            <div class="card-body">
              <div class="text-muted small text-uppercase fw-semibold">Total Users</div>
              <div class="fs-2 fw-bold text-primary mt-1">{{ data.metrics.totalUsers }}</div>
            </div>
          </div>
        </div>
      </div>

      <div class="card border-0 shadow-sm">
        <div class="card-header bg-white d-flex justify-content-between align-items-center">
          <span class="fw-semibold">Recent Tenant Registrations</span>
          <a routerLink="/platform-admin/tenants" class="small text-decoration-none">View all</a>
        </div>
        @if (data.recentTenants.length === 0) {
          <div class="card-body text-center text-muted py-4">No tenants registered yet.</div>
        } @else {
          <div class="table-responsive">
            <table class="table table-hover align-middle mb-0">
              <thead class="table-light">
                <tr>
                  <th>Name</th>
                  <th>Slug</th>
                  <th>Status</th>
                  <th>Plan</th>
                  <th>Created</th>
                  <th class="text-end">Actions</th>
                </tr>
              </thead>
              <tbody>
                @for (tenant of data.recentTenants; track tenant.id) {
                  <tr>
                    <td class="fw-semibold">{{ tenant.name }}</td>
                    <td>
                      <code>{{ tenant.slug }}</code>
                    </td>
                    <td>
                      <span
                        class="badge"
                        [class.text-bg-success]="tenant.status === 'ACTIVE'"
                        [class.text-bg-warning]="tenant.status === 'SUSPENDED'"
                        [class.text-bg-secondary]="tenant.status === 'DELETED'"
                      >
                        {{ tenant.status }}
                      </span>
                    </td>
                    <td>{{ tenant.plan?.name ?? 'Default' }}</td>
                    <td class="small text-muted">{{ tenant.createdAt | date: 'mediumDate' }}</td>
                    <td class="text-end">
                      <a
                        [routerLink]="['/platform-admin/tenants', tenant.id]"
                        class="btn btn-outline-secondary btn-sm"
                      >
                        Inspect
                      </a>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      </div>
    }
  `,
})
export class PlatformAdminOverviewComponent implements OnInit {
  private readonly service = inject(PlatformAdminService);

  readonly loading = signal(true);
  readonly errorMessage = signal<string | null>(null);
  readonly overview = signal<PlatformAdminOverview | null>(null);

  ngOnInit(): void {
    this.loadOverview();
  }

  loadOverview(): void {
    this.loading.set(true);
    this.errorMessage.set(null);
    this.service.getOverview().subscribe({
      next: (data) => {
        this.overview.set(data);
        this.loading.set(false);
      },
      error: (err: unknown) => {
        this.loading.set(false);
        this.errorMessage.set(
          err instanceof HttpErrorResponse
            ? String(err.error?.error?.message ?? 'Failed to load platform overview.')
            : 'Failed to load platform overview.',
        );
      },
    });
  }
}
