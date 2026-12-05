import { DatePipe } from '@angular/common';
import { Component, DestroyRef, inject, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import type { CampaignDto } from '@whatsapp-saas/shared-types';
import { catchError, EMPTY, map, Subject, switchMap } from 'rxjs';
import { campaignStatusBadgeClass, materializationBadgeClass } from './campaign-status-badge';
import { CampaignsApiService, extractCampaignApiError } from './campaigns.service';

@Component({
  selector: 'app-campaigns-list',
  standalone: true,
  imports: [FormsModule, RouterLink, DatePipe],
  template: `
    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
      <div>
        <h1 class="h3 mb-1">Campaigns</h1>
        <p class="text-muted mb-0">
          Create, configure, and materialize immutable audience snapshots for WhatsApp campaigns.
        </p>
      </div>
      <a class="btn btn-success btn-sm" routerLink="/campaigns/new">
        <i class="fa-solid fa-plus me-1"></i>
        Create Campaign
      </a>
    </div>

    @if (error()) {
      <div
        class="alert alert-danger d-flex flex-wrap justify-content-between align-items-center gap-2"
        role="alert"
      >
        <span>{{ error() }}</span>
        <button type="button" class="btn btn-outline-danger btn-sm" (click)="loadCampaigns(false)">
          <i class="fa-solid fa-rotate-right me-1"></i>
          Retry
        </button>
      </div>
    }

    @if (notice()) {
      <div class="alert alert-success alert-dismissible fade show" role="alert">
        {{ notice() }}
        <button
          type="button"
          class="btn-close"
          aria-label="Close notification"
          (click)="notice.set(null)"
        ></button>
      </div>
    }

    @if (pendingDelete()) {
      <div class="card border-danger shadow-sm mb-3">
        <div class="card-body d-flex flex-wrap justify-content-between align-items-center gap-3">
          <div>
            <div class="fw-semibold text-danger">
              <i class="fa-solid fa-triangle-exclamation me-1"></i>
              Delete Draft Campaign "{{ pendingDelete()!.name }}"?
            </div>
            <div class="small text-muted">
              This action permanently deletes the unmaterialized draft campaign and cannot be
              undone.
            </div>
          </div>
          <div class="d-flex gap-2">
            <button
              type="button"
              class="btn btn-outline-secondary btn-sm"
              [disabled]="deletingId() === pendingDelete()!.id"
              (click)="pendingDelete.set(null)"
            >
              Cancel
            </button>
            <button
              type="button"
              class="btn btn-danger btn-sm"
              [disabled]="deletingId() === pendingDelete()!.id"
              (click)="confirmDelete()"
            >
              {{ deletingId() === pendingDelete()!.id ? 'Deleting...' : 'Confirm Delete' }}
            </button>
          </div>
        </div>
      </div>
    }

    <div class="card border-0 shadow-sm mb-3">
      <div class="card-body">
        <div class="row g-2 align-items-end">
          <div class="col-12 col-md-5">
            <label for="campaignSearch" class="form-label small text-muted mb-1">
              Search Campaigns
            </label>
            <input
              id="campaignSearch"
              type="text"
              class="form-control"
              placeholder="Search by campaign name or description..."
              [(ngModel)]="search"
              (keyup.enter)="loadCampaigns(false)"
            />
          </div>
          <div class="col-8 col-md-4">
            <label for="campaignStatusFilter" class="form-label small text-muted mb-1">
              Status
            </label>
            <select
              id="campaignStatusFilter"
              class="form-select"
              [(ngModel)]="statusFilter"
              (change)="loadCampaigns(false)"
            >
              <option value="ALL">All Statuses</option>
              <option value="DRAFT">DRAFT</option>
              <option value="SCHEDULED">SCHEDULED</option>
              <option value="QUEUED">QUEUED</option>
              <option value="RUNNING">RUNNING</option>
              <option value="PAUSED">PAUSED</option>
              <option value="COMPLETED">COMPLETED</option>
              <option value="CANCELLED">CANCELLED</option>
              <option value="FAILED">FAILED</option>
            </select>
          </div>
          <div class="col-4 col-md-3 d-grid">
            <button
              type="button"
              class="btn btn-outline-secondary"
              [disabled]="loading()"
              (click)="loadCampaigns(false)"
            >
              <i class="fa-solid fa-magnifying-glass me-1"></i>
              Filter
            </button>
          </div>
        </div>
      </div>
    </div>

    <div class="card border-0 shadow-sm">
      <div class="table-responsive">
        <table class="table table-hover align-middle mb-0">
          <thead class="table-light">
            <tr>
              <th>Campaign</th>
              <th>Type</th>
              <th>Status</th>
              <th>Audience</th>
              <th>Created</th>
              <th class="text-end">Actions</th>
            </tr>
          </thead>
          <tbody>
            @if (loading() && campaigns().length === 0) {
              <tr>
                <td colspan="6" class="text-center py-4 text-muted">
                  <span
                    class="spinner-border spinner-border-sm me-2"
                    role="status"
                    aria-hidden="true"
                  ></span>
                  Loading campaigns...
                </td>
              </tr>
            } @else if (campaigns().length === 0) {
              <tr>
                <td colspan="6" class="text-center py-5 text-muted">
                  <i class="fa-solid fa-bullhorn fa-lg mb-2 d-block"></i>
                  No campaigns found. Create your first draft campaign to configure templates and
                  audience snapshots.
                </td>
              </tr>
            } @else {
              @for (campaign of campaigns(); track campaign.id) {
                <tr>
                  <td>
                    <a
                      class="fw-semibold text-decoration-none"
                      [routerLink]="['/campaigns', campaign.id]"
                    >
                      {{ campaign.name }}
                    </a>
                    @if (campaign.description) {
                      <div class="small text-muted text-truncate" style="max-width: 280px">
                        {{ campaign.description }}
                      </div>
                    }
                  </td>
                  <td>
                    <span class="badge text-bg-light border">{{ campaign.campaignType }}</span>
                  </td>
                  <td>
                    <span class="badge {{ statusClass(campaign.status) }} me-1">
                      {{ campaign.status }}
                    </span>
                    <span class="badge {{ matClass(campaign.materializationStatus) }}">
                      {{ campaign.materializationStatus }}
                    </span>
                  </td>
                  <td>
                    @if (campaign.audienceSummary) {
                      <span class="fw-semibold">{{
                        campaign.audienceSummary.materializedCount
                      }}</span>
                      <span class="small text-muted">
                        eligible ({{ campaign.audienceSummary.excludedCount }} excluded)
                      </span>
                    } @else {
                      <span class="small text-muted">Not materialized</span>
                    }
                  </td>
                  <td class="small text-muted">
                    {{ campaign.createdAt | date: 'mediumDate' }}
                  </td>
                  <td class="text-end">
                    <div class="btn-group btn-group-sm">
                      <a
                        class="btn btn-outline-primary"
                        [routerLink]="['/campaigns', campaign.id]"
                        title="View campaign details"
                      >
                        <i class="fa-solid fa-eye"></i>
                      </a>
                      @if (campaign.status === 'DRAFT') {
                        <a
                          class="btn btn-outline-secondary"
                          [routerLink]="['/campaigns', campaign.id, 'edit']"
                          title="Edit draft campaign"
                        >
                          <i class="fa-solid fa-pen"></i>
                        </a>
                      }
                      @if (canDelete(campaign)) {
                        <button
                          type="button"
                          class="btn btn-outline-danger"
                          title="Delete unmaterialized draft"
                          (click)="requestDelete(campaign)"
                        >
                          <i class="fa-solid fa-trash"></i>
                        </button>
                      }
                    </div>
                  </td>
                </tr>
              }
            }
          </tbody>
        </table>
      </div>

      @if (hasMore()) {
        <div class="card-footer bg-white text-center py-3">
          <button
            type="button"
            class="btn btn-outline-primary btn-sm"
            [disabled]="loading()"
            (click)="loadCampaigns(true)"
          >
            {{ loading() ? 'Loading...' : 'Load More Campaigns' }}
          </button>
        </div>
      }
    </div>
  `,
})
export class CampaignsListComponent implements OnInit {
  private readonly campaignsApi = inject(CampaignsApiService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly loadRequests$ = new Subject<{
    append: boolean;
    search?: string;
    status: string;
    cursor?: string;
  }>();

  readonly campaigns = signal<CampaignDto[]>([]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly notice = signal<string | null>(null);
  readonly hasMore = signal(false);
  readonly nextCursor = signal<string | null>(null);
  readonly pendingDelete = signal<CampaignDto | null>(null);
  readonly deletingId = signal<string | null>(null);

  search = '';
  statusFilter = 'ALL';

  constructor() {
    this.loadRequests$
      .pipe(
        switchMap((req) =>
          this.campaignsApi
            .list({
              search: req.search,
              status: req.status,
              cursor: req.cursor,
              limit: 20,
            })
            .pipe(
              map((page) => ({ req, page })),
              catchError((err) => {
                this.loading.set(false);
                this.error.set(extractCampaignApiError(err, 'Failed to load campaigns.'));
                return EMPTY;
              }),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ req, page }) => {
        if (req.append) {
          const existingIds = new Set(this.campaigns().map((c) => c.id));
          const merged = [
            ...this.campaigns(),
            ...page.items.filter((item) => !existingIds.has(item.id)),
          ];
          this.campaigns.set(merged);
        } else {
          this.campaigns.set(page.items);
        }
        this.nextCursor.set(page.nextCursor);
        this.hasMore.set(page.hasMore);
        this.loading.set(false);
      });
  }

  ngOnInit(): void {
    this.loadCampaigns(false);
  }

  statusClass(status: CampaignDto['status']): string {
    return campaignStatusBadgeClass(status);
  }

  matClass(status: CampaignDto['materializationStatus']): string {
    return materializationBadgeClass(status);
  }

  canDelete(campaign: CampaignDto): boolean {
    return campaign.status === 'DRAFT' && campaign.materializationStatus === 'NOT_STARTED';
  }

  requestDelete(campaign: CampaignDto): void {
    this.pendingDelete.set(campaign);
  }

  confirmDelete(): void {
    const target = this.pendingDelete();
    if (!target || this.deletingId()) {
      return;
    }

    this.deletingId.set(target.id);
    this.error.set(null);

    this.campaignsApi
      .delete(target.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.deletingId.set(null);
          this.pendingDelete.set(null);
          this.campaigns.update((list) => list.filter((c) => c.id !== target.id));
          this.notice.set(`Deleted draft campaign "${target.name}".`);
        },
        error: (err) => {
          this.deletingId.set(null);
          this.error.set(extractCampaignApiError(err, 'Failed to delete campaign.'));
        },
      });
  }

  loadCampaigns(append: boolean): void {
    if (append && this.loading()) {
      return;
    }

    const cursor = append ? (this.nextCursor() ?? undefined) : undefined;
    if (!append) {
      this.nextCursor.set(null);
      this.hasMore.set(false);
    }

    this.loading.set(true);
    this.error.set(null);
    this.loadRequests$.next({
      append,
      search: this.search.trim() || undefined,
      status: this.statusFilter,
      cursor,
    });
  }
}
