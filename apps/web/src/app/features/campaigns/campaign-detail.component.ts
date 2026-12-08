import { DatePipe, JsonPipe } from '@angular/common';
import { Component, computed, DestroyRef, inject, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { catchError, EMPTY, map, Subject, switchMap } from 'rxjs';
import type {
  CampaignAudienceExclusionDto,
  CampaignAudiencePreviewDto,
  CampaignAudienceStatusDto,
  CampaignDto,
  CampaignExclusionReasonDto,
  CampaignRecipientDto,
  CampaignRecipientSnapshotV1,
  CampaignStatsDto,
  ContactGroupDto,
} from '@whatsapp-saas/shared-types';
import { GroupsApiService } from '../groups/groups.service';
import {
  campaignStatusBadgeClass,
  exclusionReasonLabel,
  formatUtcIsoToLocalDateTimeInput,
  materializationBadgeClass,
  parseLocalDateTimeInputToUtcIso,
} from './campaign-status-badge';
import { CampaignsApiService, extractCampaignApiError } from './campaigns.service';

type DetailTab = 'overview' | 'audience' | 'recipients' | 'exclusions' | 'configuration';

const EXCLUSION_REASONS: CampaignExclusionReasonDto[] = [
  'CONSENT_OPTED_OUT',
  'CONSENT_UNKNOWN',
  'INVALID_PHONE',
  'ARCHIVED_CONTACT',
];

@Component({
  selector: 'app-campaign-detail',
  standalone: true,
  imports: [FormsModule, RouterLink, DatePipe, JsonPipe],
  template: `
    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
      <div>
        <div class="d-flex flex-wrap align-items-center gap-2">
          <h1 class="h3 mb-0">{{ campaign()?.name ?? 'Campaign Details' }}</h1>
          @if (campaign()) {
            <span class="badge {{ statusClass(campaign()!.status) }}">
              {{ campaign()!.status }}
            </span>
            <span class="badge {{ matClass(campaign()!.materializationStatus) }}">
              {{ campaign()!.materializationStatus }}
            </span>
          }
        </div>
        @if (campaign()?.description) {
          <p class="text-muted mb-0 mt-1">{{ campaign()!.description }}</p>
        }
      </div>

      <div class="d-flex flex-wrap gap-2">
        <a class="btn btn-outline-secondary btn-sm" routerLink="/campaigns">
          <i class="fa-solid fa-arrow-left me-1"></i>
          All Campaigns
        </a>
        @if (campaign()) {
          <button
            type="button"
            class="btn btn-outline-secondary btn-sm"
            [disabled]="acting()"
            (click)="refreshAudienceStatus()"
          >
            <i class="fa-solid fa-rotate me-1"></i>
            Refresh Status
          </button>
        }
        @if (campaign()?.status === 'DRAFT') {
          <a
            class="btn btn-outline-primary btn-sm"
            [routerLink]="['/campaigns', campaign()!.id, 'edit']"
          >
            <i class="fa-solid fa-pen me-1"></i>
            Edit Draft
          </a>
        }
      </div>
    </div>

    @if (error()) {
      <div class="alert alert-danger" role="alert">{{ error() }}</div>
    }
    @if (notice()) {
      <div class="alert alert-success" role="alert">{{ notice() }}</div>
    }

    @if (loading()) {
      <div class="card border-0 shadow-sm">
        <div class="card-body py-5 text-center text-muted">
          <span
            class="spinner-border spinner-border-sm me-2"
            role="status"
            aria-hidden="true"
          ></span>
          Loading campaign details...
        </div>
      </div>
    } @else if (campaign()) {
      @if (confirmAction()) {
        <div class="card border-warning shadow-sm mb-3">
          <div class="card-body d-flex flex-wrap justify-content-between align-items-center gap-3">
            <div>
              <div class="fw-semibold">
                <i class="fa-solid fa-triangle-exclamation text-warning me-1"></i>
                {{
                  confirmAction() === 'delete'
                    ? 'Confirm Draft Deletion'
                    : 'Confirm Campaign Cancellation'
                }}
              </div>
              <div class="small text-muted">
                {{
                  confirmAction() === 'delete'
                    ? 'This permanently removes this unmaterialized draft campaign.'
                    : 'Cancelling transitions this campaign to CANCELLED and cannot be undone.'
                }}
              </div>
            </div>
            <div class="d-flex gap-2">
              <button
                type="button"
                class="btn btn-outline-secondary btn-sm"
                [disabled]="acting()"
                (click)="confirmAction.set(null)"
              >
                Keep Campaign
              </button>
              <button
                type="button"
                class="btn btn-danger btn-sm"
                [disabled]="acting()"
                (click)="executeConfirmedAction()"
              >
                {{ acting() ? 'Processing...' : 'Confirm' }}
              </button>
            </div>
          </div>
        </div>
      }

      <ul class="nav nav-tabs mb-3" role="tablist">
        <li class="nav-item">
          <button
            type="button"
            class="nav-link"
            [class.active]="activeTab() === 'overview'"
            (click)="selectTab('overview')"
          >
            Overview
          </button>
        </li>
        <li class="nav-item">
          <button
            type="button"
            class="nav-link"
            [class.active]="activeTab() === 'audience'"
            (click)="selectTab('audience')"
          >
            Audience
          </button>
        </li>
        <li class="nav-item">
          <button
            type="button"
            class="nav-link"
            [class.active]="activeTab() === 'recipients'"
            (click)="selectTab('recipients')"
          >
            Recipients ({{ stats()?.totalRecipients ?? 0 }})
          </button>
        </li>
        <li class="nav-item">
          <button
            type="button"
            class="nav-link"
            [class.active]="activeTab() === 'exclusions'"
            (click)="selectTab('exclusions')"
          >
            Exclusions ({{ audienceStatus()?.summary?.excludedCount ?? 0 }})
          </button>
        </li>
        <li class="nav-item">
          <button
            type="button"
            class="nav-link"
            [class.active]="activeTab() === 'configuration'"
            (click)="selectTab('configuration')"
          >
            Configuration
          </button>
        </li>
      </ul>

      @if (activeTab() === 'overview') {
        <div class="row g-3 mb-3">
          <div class="col-6 col-md-3">
            <div class="card border-0 shadow-sm p-3 h-100">
              <div class="small text-muted">Lifecycle Status</div>
              <div class="h5 mb-0 mt-1">{{ campaign()!.status }}</div>
              <div class="small text-muted mt-1">{{ campaign()!.campaignType }}</div>
            </div>
          </div>
          <div class="col-6 col-md-3">
            <div class="card border-0 shadow-sm p-3 h-100">
              <div class="small text-muted">Audience Materialization</div>
              <div class="h5 mb-0 mt-1">{{ campaign()!.materializationStatus }}</div>
              <div class="small text-muted mt-1">
                {{
                  campaign()!.materializedAt
                    ? (campaign()!.materializedAt | date: 'short')
                    : 'Not materialized yet'
                }}
              </div>
            </div>
          </div>
          <div class="col-6 col-md-3">
            <div class="card border-0 shadow-sm p-3 h-100">
              <div class="small text-muted">Eligible Recipients</div>
              <div class="h5 mb-0 mt-1 text-success">
                {{ audienceStatus()?.summary?.materializedCount ?? stats()?.totalRecipients ?? 0 }}
              </div>
              <div class="small text-muted mt-1">Immutable snapshot rows</div>
            </div>
          </div>
          <div class="col-6 col-md-3">
            <div class="card border-0 shadow-sm p-3 h-100">
              <div class="small text-muted">Excluded Contacts</div>
              <div class="h5 mb-0 mt-1 text-warning-emphasis">
                {{ audienceStatus()?.summary?.excludedCount ?? 0 }}
              </div>
              <div class="small text-muted mt-1">Recorded in exclusion log</div>
            </div>
          </div>
        </div>

        <div class="card border-0 shadow-sm mb-3">
          <div class="card-body">
            <h2 class="h6 mb-3">Campaign Summary</h2>
            <dl class="row mb-0">
              <dt class="col-sm-3 text-muted">Template</dt>
              <dd class="col-sm-9">
                @if (campaign()!.templateName) {
                  {{ campaign()!.templateName }} ({{ campaign()!.templateLanguage }})
                } @else {
                  <span class="text-muted">No template assigned</span>
                }
              </dd>
              <dt class="col-sm-3 text-muted">Scheduled At</dt>
              <dd class="col-sm-9">
                {{
                  campaign()!.scheduledAt ? (campaign()!.scheduledAt | date: 'medium') : 'Not set'
                }}
              </dd>
              <dt class="col-sm-3 text-muted">Created</dt>
              <dd class="col-sm-9">{{ campaign()!.createdAt | date: 'medium' }}</dd>
              <dt class="col-sm-3 text-muted">Last Updated</dt>
              <dd class="col-sm-9">{{ campaign()!.updatedAt | date: 'medium' }}</dd>
            </dl>

            @if (campaign()!.dispatchError) {
              <div class="alert alert-danger small mt-3 mb-0">
                <i class="fa-solid fa-triangle-exclamation me-1"></i>
                Dispatch error: {{ campaign()!.dispatchError }}
              </div>
            } @else if (campaign()!.status === 'COMPLETED') {
              <div class="alert alert-success small mt-3 mb-0">
                <i class="fa-solid fa-circle-check me-1"></i>
                Campaign dispatch completed. Delivery and read receipts continue updating from Meta
                webhooks.
              </div>
            } @else if (campaign()!.status === 'QUEUED' || campaign()!.status === 'RUNNING') {
              <div class="alert alert-info small mt-3 mb-0">
                <i class="fa-solid fa-paper-plane me-1"></i>
                Campaign is {{ campaign()!.status }} and sending through the WhatsApp outbound
                pipeline.
                @if (campaign()!.dispatchPreparedAt) {
                  (Recipients prepared at {{ campaign()!.dispatchPreparedAt | date: 'short' }}.)
                }
              </div>
            } @else {
              <div class="alert alert-light border small mt-3 mb-0">
                <i class="fa-solid fa-circle-info me-1"></i>
                Materialize an audience and assign an APPROVED template to start sending this
                campaign.
              </div>
            }
          </div>
        </div>

        @if (stats()) {
          <div class="card border-0 shadow-sm mb-3">
            <div class="card-body">
              <h2 class="h6 mb-3">Delivery Progress</h2>
              <div class="row g-2 text-center">
                <div class="col-4 col-md-2">
                  <div class="border rounded p-2">
                    <div class="small text-muted">Queued</div>
                    <div class="fw-semibold">{{ stats()!.byStatus['QUEUED'] ?? 0 }}</div>
                  </div>
                </div>
                <div class="col-4 col-md-2">
                  <div class="border rounded p-2">
                    <div class="small text-muted">Processing</div>
                    <div class="fw-semibold">{{ stats()!.byStatus['PROCESSING'] ?? 0 }}</div>
                  </div>
                </div>
                <div class="col-4 col-md-2">
                  <div class="border rounded p-2">
                    <div class="small text-muted">Sent</div>
                    <div class="fw-semibold text-primary">
                      {{ stats()!.byStatus['SENT'] ?? 0 }}
                    </div>
                  </div>
                </div>
                <div class="col-4 col-md-2">
                  <div class="border rounded p-2">
                    <div class="small text-muted">Delivered</div>
                    <div class="fw-semibold text-success">
                      {{ stats()!.byStatus['DELIVERED'] ?? 0 }}
                    </div>
                  </div>
                </div>
                <div class="col-4 col-md-2">
                  <div class="border rounded p-2">
                    <div class="small text-muted">Read</div>
                    <div class="fw-semibold text-success">
                      {{ stats()!.byStatus['READ'] ?? 0 }}
                    </div>
                  </div>
                </div>
                <div class="col-4 col-md-2">
                  <div class="border rounded p-2">
                    <div class="small text-muted">Failed / Skipped</div>
                    <div class="fw-semibold text-danger">
                      {{
                        (stats()!.byStatus['FAILED'] ?? 0) +
                          (stats()!.byStatus['SKIPPED'] ?? 0) +
                          (stats()!.byStatus['UNKNOWN'] ?? 0)
                      }}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        }

        <div class="card border-0 shadow-sm">
          <div class="card-body">
            <h2 class="h6 mb-3">Lifecycle Actions</h2>
            @if (canStartSending()) {
              <div class="mb-3">
                <button
                  type="button"
                  class="btn btn-success btn-sm"
                  [disabled]="acting()"
                  (click)="startSending()"
                >
                  <i class="fa-solid fa-paper-plane me-1"></i>
                  {{ acting() ? 'Starting...' : 'Start Sending Campaign' }}
                </button>
              </div>
            }
            @if (campaign()!.status === 'DRAFT') {
              <div class="row g-2 align-items-end mb-3">
                <div class="col-12 col-md-5">
                  <label for="detailScheduleAt" class="form-label small text-muted mb-1">
                    Schedule Timestamp (requires APPROVED template)
                  </label>
                  <input
                    id="detailScheduleAt"
                    type="datetime-local"
                    class="form-control form-control-sm"
                    [(ngModel)]="scheduleAtLocal"
                  />
                </div>
                <div class="col-12 col-md-7 d-flex flex-wrap gap-2">
                  <button
                    type="button"
                    class="btn btn-info btn-sm text-dark"
                    [disabled]="acting() || !campaign()!.templateId || !scheduleAtLocal"
                    (click)="scheduleCampaign()"
                  >
                    <i class="fa-solid fa-calendar-check me-1"></i>
                    Schedule Campaign
                  </button>
                  <button
                    type="button"
                    class="btn btn-outline-warning btn-sm"
                    [disabled]="acting()"
                    (click)="confirmAction.set('cancel')"
                  >
                    Cancel Campaign
                  </button>
                  @if (canDeleteDraft()) {
                    <button
                      type="button"
                      class="btn btn-outline-danger btn-sm"
                      [disabled]="acting()"
                      (click)="confirmAction.set('delete')"
                    >
                      Delete Draft
                    </button>
                  }
                </div>
              </div>
            } @else if (
              campaign()!.status === 'SCHEDULED' ||
              campaign()!.status === 'QUEUED' ||
              campaign()!.status === 'RUNNING'
            ) {
              <button
                type="button"
                class="btn btn-outline-danger btn-sm"
                [disabled]="acting()"
                (click)="confirmAction.set('cancel')"
              >
                Cancel Campaign
              </button>
            } @else {
              <p class="small text-muted mb-0">
                No public lifecycle transitions are available for campaigns in
                <code>{{ campaign()!.status }}</code> status.
              </p>
            }
          </div>
        </div>
      }

      @if (activeTab() === 'audience') {
        <div class="card border-0 shadow-sm mb-3">
          <div class="card-body">
            <h2 class="h6 mb-2">Audience Selection & Materialization</h2>
            <p class="small text-muted mb-3">
              Contacts across selected groups are deduplicated and evaluated against authoritative
              marketing consent (<code>OPTED_IN</code> required; <code>UNKNOWN</code> and
              <code>OPTED_OUT</code> are excluded). Eligible contacts are captured as immutable
              snapshots.
            </p>

            @if (audienceStatus()?.materializationError) {
              <div class="alert alert-danger small" role="alert">
                <strong>Last Materialization Error:</strong>
                {{ audienceStatus()!.materializationError }}
              </div>
            }

            <div class="row g-2 mb-3">
              @for (group of groups(); track group.id) {
                <div class="col-12 col-md-4">
                  <label class="card p-2 h-100">
                    <div class="form-check">
                      <input
                        class="form-check-input"
                        type="checkbox"
                        [checked]="isGroupSelected(group.id)"
                        [disabled]="!canEditAudienceSelection()"
                        (change)="toggleGroup(group.id)"
                      />
                      <span class="form-check-label fw-semibold">{{ group.name }}</span>
                    </div>
                  </label>
                </div>
              }
            </div>

            <div class="d-flex flex-wrap gap-2">
              <button
                type="button"
                class="btn btn-outline-primary btn-sm"
                [disabled]="previewing() || selectedGroupIds().length === 0"
                (click)="previewAudience()"
              >
                {{ previewing() ? 'Previewing...' : 'Preview Audience' }}
              </button>
              @if (canMaterializeOrRetry()) {
                <button
                  type="button"
                  class="btn btn-success btn-sm"
                  [disabled]="materializing() || selectedGroupIds().length === 0"
                  (click)="materializeAudience()"
                >
                  {{
                    materializing()
                      ? 'Materializing...'
                      : campaign()!.materializationStatus === 'FAILED'
                        ? 'Retry Materialization'
                        : 'Materialize Audience'
                  }}
                </button>
              }
              <button
                type="button"
                class="btn btn-outline-secondary btn-sm"
                (click)="refreshAudienceStatus()"
              >
                <i class="fa-solid fa-rotate me-1"></i>
                Refresh Status
              </button>
            </div>

            @if (previewResult()) {
              <div class="mt-3 p-3 bg-light rounded border small">
                <strong>Preview Estimate:</strong>
                {{ previewResult()!.eligibleCount }} eligible,
                {{ previewResult()!.excludedCount }} excluded ({{
                  previewResult()!.duplicateCount
                }}
                duplicates removed across {{ previewResult()!.batchCount }} batch(es)).
              </div>
            }
          </div>
        </div>
      }

      @if (activeTab() === 'recipients') {
        <div class="card border-0 shadow-sm">
          <div
            class="card-header bg-white d-flex flex-wrap justify-content-between align-items-center gap-2"
          >
            <span class="fw-semibold">Materialized Recipient Snapshots</span>
            <select
              class="form-select form-select-sm"
              style="width: auto"
              aria-label="Filter recipients by status"
              [(ngModel)]="recipientStatusFilter"
              (change)="loadRecipients(false)"
            >
              <option value="ALL">All Statuses</option>
              <option value="PENDING">PENDING</option>
              <option value="SKIPPED">SKIPPED</option>
              <option value="CANCELLED">CANCELLED</option>
              <option value="FAILED">FAILED</option>
            </select>
          </div>
          <div class="table-responsive">
            <table class="table table-hover align-middle mb-0">
              <thead class="table-light">
                <tr>
                  <th>Snapshot Name</th>
                  <th>Snapshot Phone</th>
                  <th>Consent at Snapshot</th>
                  <th>Version</th>
                  <th>Captured At</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                @if (recipients().length === 0) {
                  <tr>
                    <td colspan="6" class="text-center py-4 text-muted">
                      No recipient snapshots found.
                    </td>
                  </tr>
                } @else {
                  @for (rec of recipients(); track rec.id) {
                    <tr>
                      <td>
                        <div class="fw-semibold">
                          {{ snapshotOf(rec).displayName || 'Unnamed Contact' }}
                        </div>
                        @if (rec.liveContact.name !== snapshotOf(rec).displayName) {
                          <div class="small text-muted">
                            Live Contact: {{ rec.liveContact.name || 'Unnamed' }}
                          </div>
                        }
                      </td>
                      <td>
                        <code>{{ snapshotOf(rec).phoneE164 }}</code>
                        @if (rec.liveContact.phoneE164 !== snapshotOf(rec).phoneE164) {
                          <div class="small text-muted">
                            Live Phone: {{ rec.liveContact.phoneE164 }}
                          </div>
                        }
                      </td>
                      <td>
                        <span class="badge text-bg-light border">
                          {{ snapshotOf(rec).consentStatusAtSnapshot }}
                        </span>
                      </td>
                      <td>v{{ rec.snapshotVersion }}</td>
                      <td class="small text-muted">
                        {{ snapshotOf(rec).capturedAt | date: 'short' }}
                      </td>
                      <td>
                        <span class="badge text-bg-secondary">{{ rec.status }}</span>
                      </td>
                    </tr>
                  }
                }
              </tbody>
            </table>
          </div>
          @if (recipientsHasMore()) {
            <div class="card-footer bg-white text-center">
              <button
                type="button"
                class="btn btn-outline-primary btn-sm"
                (click)="loadRecipients(true)"
              >
                Load More Recipients
              </button>
            </div>
          }
        </div>
      }

      @if (activeTab() === 'exclusions') {
        <div class="card border-0 shadow-sm">
          <div
            class="card-header bg-white d-flex flex-wrap justify-content-between align-items-center gap-2"
          >
            <span class="fw-semibold">Audience Exclusions</span>
            <select
              class="form-select form-select-sm"
              style="width: auto"
              aria-label="Filter exclusions by reason"
              [(ngModel)]="exclusionReasonFilter"
              (change)="loadExclusions(false)"
            >
              <option value="ALL">All Reasons</option>
              @for (reason of exclusionReasonKeys; track reason) {
                <option [value]="reason">{{ reasonLabel(reason) }}</option>
              }
            </select>
          </div>
          <div class="table-responsive">
            <table class="table table-hover align-middle mb-0">
              <thead class="table-light">
                <tr>
                  <th>Contact Snapshot</th>
                  <th>Reason</th>
                  <th>Detail</th>
                  <th>Recorded At</th>
                </tr>
              </thead>
              <tbody>
                @if (exclusions().length === 0) {
                  <tr>
                    <td colspan="4" class="text-center py-4 text-muted">
                      No audience exclusions recorded.
                    </td>
                  </tr>
                } @else {
                  @for (ex of exclusions(); track ex.id) {
                    <tr>
                      <td>
                        <div class="fw-semibold">
                          {{ exclusionSnapshot(ex).displayName || 'Unnamed Contact' }}
                        </div>
                        <div class="small text-muted">{{ exclusionSnapshot(ex).phoneE164 }}</div>
                      </td>
                      <td>
                        <span class="badge text-bg-warning">{{ reasonLabel(ex.reason) }}</span>
                      </td>
                      <td class="small">{{ ex.detail || '-' }}</td>
                      <td class="small text-muted">{{ ex.createdAt | date: 'short' }}</td>
                    </tr>
                  }
                }
              </tbody>
            </table>
          </div>
          @if (exclusionsHasMore()) {
            <div class="card-footer bg-white text-center">
              <button
                type="button"
                class="btn btn-outline-primary btn-sm"
                (click)="loadExclusions(true)"
              >
                Load More Exclusions
              </button>
            </div>
          }
        </div>
      }

      @if (activeTab() === 'configuration') {
        <div class="card border-0 shadow-sm">
          <div class="card-body">
            <h2 class="h6 mb-3">Stored Campaign Configuration</h2>
            <pre class="bg-light p-3 rounded border small mb-0">{{
              campaign()!.config | json
            }}</pre>
          </div>
        </div>
      }
    }
  `,
})
export class CampaignDetailComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly campaignsApi = inject(CampaignsApiService);
  private readonly groupsApi = inject(GroupsApiService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly recipientRequests$ = new Subject<{
    campaignId: string;
    append: boolean;
    status: string;
    cursor?: string;
  }>();
  private readonly exclusionRequests$ = new Subject<{
    campaignId: string;
    append: boolean;
    reason: string;
    cursor?: string;
  }>();

  readonly exclusionReasonKeys = EXCLUSION_REASONS;
  readonly activeTab = signal<DetailTab>('overview');
  readonly loading = signal(false);
  readonly acting = signal(false);
  readonly previewing = signal(false);
  readonly materializing = signal(false);
  readonly recipientsLoading = signal(false);
  readonly exclusionsLoading = signal(false);
  readonly error = signal<string | null>(null);
  readonly notice = signal<string | null>(null);
  readonly confirmAction = signal<'cancel' | 'delete' | null>(null);

  readonly campaign = signal<CampaignDto | null>(null);
  readonly stats = signal<CampaignStatsDto | null>(null);
  readonly audienceStatus = signal<CampaignAudienceStatusDto | null>(null);
  readonly groups = signal<ContactGroupDto[]>([]);
  readonly selectedGroupIds = signal<string[]>([]);
  readonly previewResult = signal<CampaignAudiencePreviewDto | null>(null);

  readonly recipients = signal<CampaignRecipientDto[]>([]);
  readonly recipientsHasMore = signal(false);
  readonly recipientsCursor = signal<string | null>(null);

  readonly exclusions = signal<CampaignAudienceExclusionDto[]>([]);
  readonly exclusionsHasMore = signal(false);
  readonly exclusionsCursor = signal<string | null>(null);

  recipientStatusFilter = 'ALL';
  exclusionReasonFilter = 'ALL';
  scheduleAtLocal = '';

  readonly canDeleteDraft = computed(() => {
    const camp = this.campaign();
    return camp !== null && camp.status === 'DRAFT' && camp.materializationStatus === 'NOT_STARTED';
  });

  constructor() {
    this.recipientRequests$
      .pipe(
        switchMap((req) =>
          this.campaignsApi
            .listRecipients(req.campaignId, { status: req.status, cursor: req.cursor, limit: 50 })
            .pipe(
              map((page) => ({ req, page })),
              catchError((err) => {
                this.recipientsLoading.set(false);
                this.error.set(extractCampaignApiError(err, 'Failed to load recipients.'));
                return EMPTY;
              }),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ req, page }) => {
        if (req.append) {
          const existingIds = new Set(this.recipients().map((r) => r.id));
          this.recipients.set([
            ...this.recipients(),
            ...page.items.filter((item) => !existingIds.has(item.id)),
          ]);
        } else {
          this.recipients.set(page.items);
        }
        this.recipientsCursor.set(page.nextCursor);
        this.recipientsHasMore.set(page.hasMore);
        this.recipientsLoading.set(false);
      });

    this.exclusionRequests$
      .pipe(
        switchMap((req) =>
          this.campaignsApi
            .listExclusions(req.campaignId, { reason: req.reason, cursor: req.cursor, limit: 50 })
            .pipe(
              map((page) => ({ req, page })),
              catchError((err) => {
                this.exclusionsLoading.set(false);
                this.error.set(extractCampaignApiError(err, 'Failed to load exclusions.'));
                return EMPTY;
              }),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ req, page }) => {
        if (req.append) {
          const existingIds = new Set(this.exclusions().map((e) => e.id));
          this.exclusions.set([
            ...this.exclusions(),
            ...page.items.filter((item) => !existingIds.has(item.id)),
          ]);
        } else {
          this.exclusions.set(page.items);
        }
        this.exclusionsCursor.set(page.nextCursor);
        this.exclusionsHasMore.set(page.hasMore);
        this.exclusionsLoading.set(false);
      });
  }

  ngOnInit(): void {
    const id = this.route.snapshot.paramMap.get('campaignId');
    if (!id) {
      this.error.set('Campaign ID is missing.');
      return;
    }

    this.loadCampaignData(id);
    this.groupsApi
      .list({ status: 'active', pageSize: 100 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.groups.set(res.items),
      });
  }

  private loadCampaignData(id: string): void {
    this.loading.set(true);
    this.error.set(null);

    this.campaignsApi
      .get(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (camp) => {
          this.campaign.set(camp);
          const audience = camp.config['audience'] as { groupIds?: unknown } | undefined;
          if (audience && Array.isArray(audience.groupIds)) {
            this.selectedGroupIds.set(audience.groupIds.map(String));
          }
          this.scheduleAtLocal = formatUtcIsoToLocalDateTimeInput(camp.scheduledAt);
          this.loading.set(false);
          this.refreshMeta(camp.id);
        },
        error: (err) => {
          this.loading.set(false);
          this.error.set(extractCampaignApiError(err, 'Failed to load campaign.'));
        },
      });
  }

  private refreshMeta(id: string): void {
    this.campaignsApi
      .getStats(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (s) => this.stats.set(s) });

    this.campaignsApi
      .getAudienceStatus(id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({ next: (a) => this.audienceStatus.set(a) });
  }

  selectTab(tab: DetailTab): void {
    this.activeTab.set(tab);
    if (tab === 'recipients' && this.recipients().length === 0) {
      this.loadRecipients(false);
    }
    if (tab === 'exclusions' && this.exclusions().length === 0) {
      this.loadExclusions(false);
    }
  }

  statusClass(status: CampaignDto['status']): string {
    return campaignStatusBadgeClass(status);
  }

  matClass(status: CampaignDto['materializationStatus']): string {
    return materializationBadgeClass(status);
  }

  reasonLabel(reason: CampaignExclusionReasonDto): string {
    return exclusionReasonLabel(reason);
  }

  snapshotOf(rec: CampaignRecipientDto): Partial<CampaignRecipientSnapshotV1> {
    return rec.snapshot as Partial<CampaignRecipientSnapshotV1>;
  }

  exclusionSnapshot(ex: CampaignAudienceExclusionDto): Partial<CampaignRecipientSnapshotV1> {
    return ex.snapshot as Partial<CampaignRecipientSnapshotV1>;
  }

  isGroupSelected(groupId: string): boolean {
    return this.selectedGroupIds().includes(groupId);
  }

  toggleGroup(groupId: string): void {
    const current = this.selectedGroupIds();
    this.selectedGroupIds.set(
      current.includes(groupId) ? current.filter((id) => id !== groupId) : [...current, groupId],
    );
    this.previewResult.set(null);
  }

  refreshAudienceStatus(): void {
    const camp = this.campaign();
    if (!camp) return;
    this.refreshMeta(camp.id);
    this.campaignsApi
      .get(camp.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => this.campaign.set(updated),
        error: (err) => this.error.set(extractCampaignApiError(err, 'Failed to refresh status.')),
      });
  }

  canEditAudienceSelection(): boolean {
    const camp = this.campaign();
    return camp !== null && camp.status === 'DRAFT' && camp.materializationStatus !== 'COMPLETED';
  }

  canMaterializeOrRetry(): boolean {
    const camp = this.campaign();
    if (!camp || camp.status !== 'DRAFT') return false;
    if (camp.materializationStatus === 'NOT_STARTED' || camp.materializationStatus === 'FAILED') {
      return true;
    }
    if (camp.materializationStatus === 'IN_PROGRESS') {
      const lease = this.audienceStatus()?.materializationLeaseExpiresAt;
      return !lease || new Date(lease).getTime() <= Date.now();
    }
    return false;
  }

  previewAudience(): void {
    const camp = this.campaign();
    if (!camp || this.previewing() || this.selectedGroupIds().length === 0) return;
    this.previewing.set(true);
    this.error.set(null);

    this.campaignsApi
      .previewAudience(camp.id, { groupIds: this.selectedGroupIds() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (preview) => {
          this.previewResult.set(preview);
          this.previewing.set(false);
        },
        error: (err) => {
          this.previewing.set(false);
          this.error.set(extractCampaignApiError(err, 'Failed to preview audience.'));
        },
      });
  }

  materializeAudience(): void {
    const camp = this.campaign();
    if (!camp || this.materializing() || this.selectedGroupIds().length === 0) return;
    this.materializing.set(true);
    this.error.set(null);
    this.notice.set(null);

    this.campaignsApi
      .materializeAudience(camp.id, { groupIds: this.selectedGroupIds() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.materializing.set(false);
          this.campaign.set(res.campaign);
          this.notice.set(
            `Materialized ${res.summary.materializedCount} eligible recipient(s) (${res.summary.excludedCount} excluded).`,
          );
          this.refreshMeta(camp.id);
          this.loadRecipients(false);
          this.loadExclusions(false);
        },
        error: (err) => {
          this.materializing.set(false);
          this.error.set(extractCampaignApiError(err, 'Failed to materialize audience.'));
          this.refreshMeta(camp.id);
        },
      });
  }

  loadRecipients(append: boolean): void {
    const camp = this.campaign();
    if (!camp || (append && this.recipientsLoading())) return;
    const cursor = append ? (this.recipientsCursor() ?? undefined) : undefined;
    if (!append) {
      this.recipientsCursor.set(null);
      this.recipientsHasMore.set(false);
    }
    this.recipientsLoading.set(true);
    this.recipientRequests$.next({
      campaignId: camp.id,
      append,
      status: this.recipientStatusFilter,
      cursor,
    });
  }

  loadExclusions(append: boolean): void {
    const camp = this.campaign();
    if (!camp || (append && this.exclusionsLoading())) return;
    const cursor = append ? (this.exclusionsCursor() ?? undefined) : undefined;
    if (!append) {
      this.exclusionsCursor.set(null);
      this.exclusionsHasMore.set(false);
    }
    this.exclusionsLoading.set(true);
    this.exclusionRequests$.next({
      campaignId: camp.id,
      append,
      reason: this.exclusionReasonFilter,
      cursor,
    });
  }

  scheduleCampaign(): void {
    const camp = this.campaign();
    if (!camp || this.acting() || !this.scheduleAtLocal.trim()) return;
    const scheduledIso = parseLocalDateTimeInputToUtcIso(this.scheduleAtLocal);
    if (!scheduledIso) {
      this.error.set('Scheduled date & time is invalid.');
      return;
    }
    this.acting.set(true);
    this.error.set(null);

    this.campaignsApi
      .update(camp.id, {
        status: 'SCHEDULED',
        campaignType: 'SCHEDULED',
        scheduledAt: scheduledIso,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.acting.set(false);
          this.campaign.set(updated);
          this.notice.set('Campaign scheduled.');
        },
        error: (err) => {
          this.acting.set(false);
          this.error.set(extractCampaignApiError(err, 'Failed to schedule campaign.'));
        },
      });
  }

  canStartSending(): boolean {
    const camp = this.campaign();
    if (!camp) return false;
    return (
      (camp.status === 'DRAFT' || camp.status === 'SCHEDULED') &&
      camp.materializationStatus === 'COMPLETED' &&
      Boolean(camp.templateId)
    );
  }

  startSending(): void {
    const camp = this.campaign();
    if (!camp || this.acting() || !this.canStartSending()) return;
    this.acting.set(true);
    this.error.set(null);
    this.notice.set(null);

    this.campaignsApi
      .dispatch(camp.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.acting.set(false);
          this.campaign.set(res.campaign);
          this.refreshMeta(camp.id);
          this.notice.set(
            res.enqueued ? 'Campaign dispatch started.' : 'Campaign queued for dispatch recovery.',
          );
        },
        error: (err) => {
          this.acting.set(false);
          this.error.set(extractCampaignApiError(err, 'Failed to start campaign dispatch.'));
        },
      });
  }

  executeConfirmedAction(): void {
    const camp = this.campaign();
    const action = this.confirmAction();
    if (!camp || !action || this.acting()) return;
    this.acting.set(true);
    this.error.set(null);

    if (action === 'delete') {
      this.campaignsApi
        .delete(camp.id)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: () => {
            this.acting.set(false);
            this.confirmAction.set(null);
            void this.router.navigate(['/campaigns']);
          },
          error: (err) => {
            this.acting.set(false);
            this.error.set(extractCampaignApiError(err, 'Failed to delete campaign.'));
          },
        });
      return;
    }

    this.campaignsApi
      .update(camp.id, { status: 'CANCELLED' })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.acting.set(false);
          this.confirmAction.set(null);
          this.campaign.set(updated);
          this.notice.set('Campaign cancelled.');
        },
        error: (err) => {
          this.acting.set(false);
          this.error.set(extractCampaignApiError(err, 'Failed to cancel campaign.'));
        },
      });
  }
}
