import { Component, computed, DestroyRef, inject, OnInit, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import type {
  CampaignAudiencePreviewDto,
  CampaignDto,
  CampaignExclusionReasonDto,
  CampaignTypeDto,
  ContactConsentStatus,
  ContactGroupDto,
  MessageTemplateDto,
} from '@whatsapp-saas/shared-types';
import { GroupsApiService } from '../groups/groups.service';
import { TemplatesApiService } from '../templates/templates.service';
import {
  exclusionReasonLabel,
  formatUtcIsoToLocalDateTimeInput,
  parseLocalDateTimeInputToUtcIso,
  parseTemplatePreview,
} from './campaign-status-badge';
import { CampaignsApiService, extractCampaignApiError } from './campaigns.service';

const EXCLUSION_REASONS: CampaignExclusionReasonDto[] = [
  'CONSENT_OPTED_OUT',
  'CONSENT_UNKNOWN',
  'INVALID_PHONE',
  'ARCHIVED_CONTACT',
];

@Component({
  selector: 'app-campaign-wizard',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
      <div>
        <h1 class="h3 mb-1">
          {{ campaignId() ? 'Edit Campaign Draft' : 'Create Campaign' }}
        </h1>
        <p class="text-muted mb-0">
          Set up your campaign details, message template, and customer list.
        </p>
      </div>
      <a class="btn btn-outline-secondary btn-sm" routerLink="/campaigns">
        <i class="fa-solid fa-arrow-left me-1"></i>
        Back to Campaigns
      </a>
    </div>

    @if (loadingInitial()) {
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
    } @else {
      @if (error()) {
        <div class="alert alert-danger" role="alert">{{ error() }}</div>
      }
      @if (notice()) {
        <div class="alert alert-success" role="alert">{{ notice() }}</div>
      }

      <div class="card border-0 shadow-sm mb-3">
        <div class="card-body py-2">
          <ul class="nav nav-pills nav-fill flex-wrap gap-1" role="tablist">
            @for (label of stepLabels; track label; let idx = $index) {
              <li class="nav-item">
                <button
                  type="button"
                  class="nav-link"
                  [class.active]="step() === idx + 1"
                  (click)="goToStep(idx + 1)"
                >
                  {{ idx + 1 }}. {{ label }}
                </button>
              </li>
            }
          </ul>
        </div>
      </div>

      <div class="card border-0 shadow-sm">
        <div class="card-body p-4">
          @if (step() === 1) {
            <h2 class="h5 mb-3">Basic Details</h2>
            <div class="row g-3">
              <div class="col-12 col-md-8">
                <label for="wizName" class="form-label fw-semibold">
                  Campaign Name <span class="text-danger">*</span>
                </label>
                <input
                  id="wizName"
                  type="text"
                  class="form-control"
                  maxlength="160"
                  placeholder="December Product Launch"
                  [(ngModel)]="name"
                />
              </div>
              <div class="col-12 col-md-4">
                <label for="wizType" class="form-label fw-semibold">Campaign Type</label>
                <select id="wizType" class="form-select" [(ngModel)]="campaignType">
                  <option value="BROADCAST">BROADCAST</option>
                  <option value="SCHEDULED">SCHEDULED</option>
                </select>
              </div>
              <div class="col-12">
                <label for="wizDesc" class="form-label fw-semibold">Description</label>
                <textarea
                  id="wizDesc"
                  class="form-control"
                  rows="3"
                  maxlength="500"
                  placeholder="Optional internal campaign summary..."
                  [(ngModel)]="description"
                ></textarea>
              </div>
              @if (campaignType === 'SCHEDULED') {
                <div class="col-12 col-md-6">
                  <label for="wizScheduledAt" class="form-label fw-semibold">
                    Scheduled Date & Time (Future)
                  </label>
                  <input
                    id="wizScheduledAt"
                    type="datetime-local"
                    class="form-control"
                    [(ngModel)]="scheduledAtLocal"
                  />
                  <div class="form-text">
                    Scheduling requires an APPROVED template and a future timestamp.
                  </div>
                </div>
              }
            </div>
          }

          @if (step() === 2) {
            <h2 class="h5 mb-3">Template Configuration</h2>
            <div class="row g-3">
              <div class="col-12 col-lg-6">
                <label for="wizTemplateFilter" class="form-label fw-semibold">
                  Filter Templates by Language
                </label>
                <input
                  id="wizTemplateFilter"
                  type="text"
                  class="form-control mb-3"
                  placeholder="e.g. en_US"
                  [ngModel]="templateLanguageFilter()"
                  (ngModelChange)="templateLanguageFilter.set($event)"
                />

                <label for="wizTemplateSelect" class="form-label fw-semibold">
                  WhatsApp Message Template
                </label>
                <select
                  id="wizTemplateSelect"
                  class="form-select"
                  [ngModel]="selectedTemplateId()"
                  (ngModelChange)="onTemplateChanged($event)"
                >
                  <option value="">No template selected (draft only)</option>
                  @for (tpl of filteredTemplates(); track tpl.id) {
                    <option [value]="tpl.id">
                      {{ tpl.name }} ({{ tpl.language }} · {{ tpl.category }} · {{ tpl.status }})
                    </option>
                  }
                </select>
                <div class="form-text">
                  Only <code>APPROVED</code> templates can be used when transitioning a campaign to
                  <code>SCHEDULED</code>.
                </div>

                @if (selectedTemplate()) {
                  <div class="mt-3 p-3 bg-light rounded border">
                    <div class="d-flex flex-wrap gap-2 align-items-center mb-2">
                      <span class="fw-semibold">{{ selectedTemplate()!.name }}</span>
                      <span class="badge text-bg-secondary">{{
                        selectedTemplate()!.language
                      }}</span>
                      <span class="badge text-bg-light border">{{
                        selectedTemplate()!.category
                      }}</span>
                      <span
                        class="badge"
                        [class.bg-success]="selectedTemplate()!.status === 'APPROVED'"
                        [class.bg-warning]="selectedTemplate()!.status !== 'APPROVED'"
                        [class.text-dark]="selectedTemplate()!.status !== 'APPROVED'"
                      >
                        {{ selectedTemplate()!.status }}
                      </span>
                    </div>
                    @if (selectedTemplate()!.status !== 'APPROVED') {
                      <div class="small text-warning-emphasis">
                        <i class="fa-solid fa-circle-info me-1"></i>
                        This template is {{ selectedTemplate()!.status }}. You may save a draft, but
                        scheduling requires an APPROVED template.
                      </div>
                    }
                  </div>
                }

                @if (requiresHeaderImage()) {
                  <div class="mt-3 p-3 border rounded bg-white">
                    <label for="headerImageUpload" class="form-label fw-semibold mb-1">
                      Header Image <span class="text-danger">*</span>
                    </label>
                    <p class="small text-muted mb-2">
                      Required for this IMAGE-header template. Upload JPG, JPEG, or PNG (max 5 MB).
                    </p>
                    <input
                      id="headerImageUpload"
                      type="file"
                      class="form-control form-control-sm"
                      accept=".jpg,.jpeg,.png,image/jpeg,image/png"
                      [disabled]="uploadingHeaderImage() || submitting()"
                      (change)="onHeaderImageSelected($event)"
                    />
                    @if (uploadingHeaderImage()) {
                      <div class="small text-muted mt-2">
                        <span
                          class="spinner-border spinner-border-sm text-success me-1"
                          aria-hidden="true"
                        ></span>
                        Uploading header image...
                      </div>
                    }
                    @if (headerImageError()) {
                      <div class="alert alert-danger py-1 px-2 small mt-2 mb-0">
                        {{ headerImageError() }}
                      </div>
                    }
                    @if (headerMediaAssetId()) {
                      <div
                        class="mt-2 d-flex align-items-center justify-content-between gap-2 bg-light border rounded p-2"
                      >
                        <div class="d-flex align-items-center gap-2 min-width-0">
                          @if (headerImagePreviewUrl()) {
                            <img
                              [src]="headerImagePreviewUrl()"
                              [alt]="headerImageFilename() || 'Header image preview'"
                              class="rounded border"
                              style="width: 48px; height: 48px; object-fit: cover"
                            />
                          } @else {
                            <i class="fa-regular fa-image fs-4 text-success" aria-hidden="true"></i>
                          }
                          <div class="min-width-0">
                            <div class="small fw-semibold text-truncate">
                              {{ headerImageFilename() || 'Uploaded header image' }}
                            </div>
                            <div class="text-success" style="font-size: 0.75rem">
                              <i class="fa-solid fa-circle-check me-1"></i>Ready for campaign
                              dispatch
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          class="btn btn-outline-danger btn-sm flex-shrink-0"
                          [disabled]="uploadingHeaderImage() || submitting()"
                          (click)="clearHeaderImage()"
                        >
                          <i class="fa-solid fa-trash-can me-1"></i>Remove
                        </button>
                      </div>
                    } @else if (!uploadingHeaderImage()) {
                      <div class="small text-danger mt-2">
                        <i class="fa-solid fa-triangle-exclamation me-1"></i>
                        Upload a header image before materializing or scheduling this campaign.
                      </div>
                    }
                  </div>
                }

                @if (templatePreview().variableIndices.length > 0) {
                  <div class="mt-3">
                    <h3 class="h6 mb-2">Template Variables</h3>
                    @for (idx of templatePreview().variableIndices; track idx) {
                      <div class="mb-2">
                        <label [for]="'tplVar' + idx" class="form-label small mb-1">
                          Variable {{ '{{' + idx + '}}' }} mapping / default
                        </label>
                        <input
                          [id]="'tplVar' + idx"
                          type="text"
                          class="form-control form-control-sm"
                          placeholder="e.g. snapshot.displayName or fixed fallback"
                          [ngModel]="templateVariables[idx] ?? ''"
                          (ngModelChange)="setTemplateVariable(idx, $event)"
                        />
                      </div>
                    }
                    @if (hasMissingVariables()) {
                      <div class="small text-danger">
                        <i class="fa-solid fa-triangle-exclamation me-1"></i>
                        Provide values or mappings for all detected template variables before
                        scheduling.
                      </div>
                    }
                  </div>
                }
              </div>

              <div class="col-12 col-lg-6">
                <div class="card bg-light border h-100">
                  <div class="card-header bg-white fw-semibold">
                    <i class="fa-solid fa-mobile-screen me-1"></i>
                    Template Preview
                  </div>
                  <div class="card-body">
                    @if (!selectedTemplate()) {
                      <p class="text-muted small mb-0">
                        Select a synced WhatsApp template to inspect its header, body, and footer
                        metadata.
                      </p>
                    } @else {
                      @if (templatePreview().headerFormat) {
                        <div class="mb-2">
                          <span class="badge text-bg-secondary mb-1">
                            HEADER ({{ templatePreview().headerFormat }})
                          </span>
                          @if (templatePreview().headerText) {
                            <div class="fw-semibold">{{ templatePreview().headerText }}</div>
                          } @else if (templatePreview().headerFormat === 'IMAGE') {
                            @if (headerImagePreviewUrl()) {
                              <img
                                [src]="headerImagePreviewUrl()"
                                alt="Campaign header preview"
                                class="img-fluid rounded border mt-1"
                                style="max-height: 160px; object-fit: contain"
                              />
                            } @else {
                              <div class="small text-muted">
                                IMAGE header — upload a JPG or PNG image to preview it here.
                              </div>
                            }
                          } @else {
                            <div class="small text-muted">
                              Non-text header ({{ templatePreview().headerFormat }}); media preview
                              not available in metadata.
                            </div>
                          }
                        </div>
                      }
                      @if (templatePreview().bodyText) {
                        <div class="mb-2 p-2 bg-white rounded border" style="white-space: pre-wrap">
                          {{ templatePreview().bodyText }}
                        </div>
                      } @else {
                        <div class="small text-muted mb-2">
                          Template body text is not exposed in the current template metadata.
                        </div>
                      }
                      @if (templatePreview().footerText) {
                        <div class="small text-muted">{{ templatePreview().footerText }}</div>
                      }
                      @if (templatePreview().unsupportedButtonsOrMedia) {
                        <div class="small text-muted mt-2">
                          <i class="fa-solid fa-circle-info me-1"></i>
                          Interactive buttons or media headers are configured on Meta and shown as
                          metadata only.
                        </div>
                      }
                    }
                  </div>
                </div>
              </div>
            </div>
          }

          @if (step() === 3) {
            <h2 class="h5 mb-3">Audience Selection</h2>
            <div class="alert alert-info small" role="note">
              <i class="fa-solid fa-layer-group me-1"></i>
              Select one or more contact groups. Contacts belonging to multiple selected groups are
              automatically deduplicated by the backend. At least one group is required by the
              current audience API.
            </div>

            @if (groups().length === 0) {
              <div class="alert alert-warning">
                No active contact groups found. Create a contact group first before materializing an
                audience.
              </div>
            } @else {
              <div class="row g-2 mb-4">
                @for (group of groups(); track group.id) {
                  <div class="col-12 col-md-6 col-lg-4">
                    <label
                      class="card h-100 p-3 cursor-pointer"
                      [class.border-success]="isGroupSelected(group.id)"
                      [class.bg-light]="isGroupSelected(group.id)"
                    >
                      <div class="form-check">
                        <input
                          class="form-check-input"
                          type="checkbox"
                          [checked]="isGroupSelected(group.id)"
                          [disabled]="isAudienceLocked()"
                          (change)="toggleGroup(group.id)"
                        />
                        <span class="form-check-label fw-semibold">{{ group.name }}</span>
                      </div>
                      <div class="small text-muted mt-1">
                        {{ group.memberCount ?? 0 }} member(s)
                      </div>
                    </label>
                  </div>
                }
              </div>
            }

            <h3 class="h6 mb-2">Optional Contact Filters</h3>
            <div class="row g-3">
              <div class="col-12 col-md-4">
                <label for="audConsentFilter" class="form-label small text-muted">
                  Consent Status Filter
                </label>
                <select
                  id="audConsentFilter"
                  class="form-select"
                  [disabled]="isAudienceLocked()"
                  [(ngModel)]="filterConsentStatus"
                  (ngModelChange)="onAudienceInputChanged()"
                >
                  <option value="">All (backend enforces marketing opt-in)</option>
                  <option value="OPTED_IN">OPTED_IN</option>
                  <option value="OPTED_OUT">OPTED_OUT</option>
                  <option value="UNKNOWN">UNKNOWN</option>
                </select>
              </div>
              <div class="col-12 col-md-4">
                <label for="audSearchFilter" class="form-label small text-muted">
                  Contact Search Filter
                </label>
                <input
                  id="audSearchFilter"
                  type="text"
                  class="form-control"
                  maxlength="120"
                  placeholder="Name or phone..."
                  [disabled]="isAudienceLocked()"
                  [(ngModel)]="filterSearch"
                  (ngModelChange)="onAudienceInputChanged()"
                />
              </div>
              <div class="col-12 col-md-4">
                <label for="audBatchSize" class="form-label small text-muted">
                  Batch Size (10–500)
                </label>
                <input
                  id="audBatchSize"
                  type="number"
                  class="form-control"
                  min="10"
                  max="500"
                  [disabled]="isAudienceLocked()"
                  [(ngModel)]="batchSize"
                  (ngModelChange)="onAudienceInputChanged()"
                />
              </div>
            </div>
          }

          @if (step() === 4) {
            <h2 class="h5 mb-3">Audience Preview</h2>
            <div class="alert alert-light border small">
              <i class="fa-solid fa-shield-halved me-1 text-success"></i>
              <strong>Authoritative Consent & Immutable Snapshots:</strong> Contacts with
              <code>UNKNOWN</code> or <code>OPTED_OUT</code> marketing consent are excluded by the
              backend. During materialization, each eligible recipient is captured as an immutable
              snapshot.
            </div>

            <div class="mb-3">
              <button
                type="button"
                class="btn btn-primary"
                [disabled]="previewing() || selectedGroupIds().length === 0 || !isNameValid()"
                (click)="runPreview()"
              >
                <i class="fa-solid fa-magnifying-glass-chart me-1"></i>
                {{
                  previewing()
                    ? 'Calculating Preview...'
                    : campaignId()
                      ? 'Run Backend Audience Preview'
                      : 'Save Draft & Preview Audience'
                }}
              </button>
              @if (selectedGroupIds().length === 0) {
                <span class="small text-danger ms-2">
                  Select at least one group in Step 3 first.
                </span>
              }
            </div>

            @if (previewResult()) {
              <div class="row g-3 mb-3">
                <div class="col-6 col-md-3">
                  <div class="card bg-light border-0 p-3">
                    <div class="small text-muted">Selected</div>
                    <div class="h4 mb-0">{{ previewResult()!.selectedCount }}</div>
                  </div>
                </div>
                <div class="col-6 col-md-3">
                  <div class="card bg-light border-0 p-3">
                    <div class="small text-muted">Deduplicated</div>
                    <div class="h4 mb-0">{{ previewResult()!.deduplicatedCount }}</div>
                    <div class="small text-muted">
                      {{ previewResult()!.duplicateCount }} duplicate(s)
                    </div>
                  </div>
                </div>
                <div class="col-6 col-md-3">
                  <div class="card bg-success-subtle border-0 p-3">
                    <div class="small text-success-emphasis">Estimated Eligible</div>
                    <div class="h4 mb-0 text-success-emphasis">
                      {{ previewResult()!.eligibleCount }}
                    </div>
                  </div>
                </div>
                <div class="col-6 col-md-3">
                  <div class="card bg-warning-subtle border-0 p-3">
                    <div class="small text-warning-emphasis">Excluded</div>
                    <div class="h4 mb-0 text-warning-emphasis">
                      {{ previewResult()!.excludedCount }}
                    </div>
                  </div>
                </div>
              </div>

              <h3 class="h6 mb-2">Exclusions by Reason</h3>
              <ul class="list-group">
                @for (reason of exclusionReasonKeys; track reason) {
                  <li class="list-group-item d-flex justify-content-between align-items-center">
                    <span>{{ reasonLabel(reason) }}</span>
                    <span class="badge text-bg-secondary rounded-pill">
                      {{ previewResult()!.exclusionsByReason[reason] }}
                    </span>
                  </li>
                }
              </ul>
            }
          }

          @if (step() === 5) {
            <h2 class="h5 mb-3">Review & Save</h2>
            <dl class="row mb-4">
              <dt class="col-sm-3 text-muted">Campaign Name</dt>
              <dd class="col-sm-9 fw-semibold">{{ name.trim() || 'Not provided' }}</dd>

              <dt class="col-sm-3 text-muted">Type</dt>
              <dd class="col-sm-9">{{ campaignType }}</dd>

              <dt class="col-sm-3 text-muted">Description</dt>
              <dd class="col-sm-9">{{ description.trim() || 'None' }}</dd>

              <dt class="col-sm-3 text-muted">Template</dt>
              <dd class="col-sm-9">
                @if (selectedTemplate()) {
                  {{ selectedTemplate()!.name }} ({{ selectedTemplate()!.language }} ·
                  {{ selectedTemplate()!.status }})
                  @if (selectedTemplate()!.status !== 'APPROVED') {
                    <span class="text-warning-emphasis small ms-1">
                      — Only APPROVED templates can be scheduled or sent.
                    </span>
                  }
                } @else {
                  None (Draft only — select an APPROVED template in Step 2 before sending)
                }
              </dd>

              @if (requiresHeaderImage()) {
                <dt class="col-sm-3 text-muted">Header Image</dt>
                <dd class="col-sm-9">
                  @if (headerMediaAssetId()) {
                    <span class="text-success fw-semibold">
                      <i class="fa-solid fa-circle-check me-1"></i>
                      {{ headerImageFilename() || 'Uploaded image ready' }}
                    </span>
                  } @else {
                    <span class="text-danger">
                      <i class="fa-solid fa-triangle-exclamation me-1"></i>
                      Missing required header image (upload in Step 2)
                    </span>
                  }
                </dd>
              }

              <dt class="col-sm-3 text-muted">Selected Groups</dt>
              <dd class="col-sm-9">{{ selectedGroupIds().length }} group(s)</dd>

              <dt class="col-sm-3 text-muted">Audience Preview</dt>
              <dd class="col-sm-9">
                @if (previewResult()) {
                  {{ previewResult()!.eligibleCount }} eligible,
                  {{ previewResult()!.excludedCount }} excluded
                } @else {
                  Not previewed yet
                }
              </dd>
            </dl>

            <div class="d-flex flex-wrap gap-2">
              <button
                type="button"
                class="btn btn-outline-primary"
                [disabled]="submitting() || !isNameValid()"
                (click)="saveDraft(false)"
              >
                <i class="fa-solid fa-floppy-disk me-1"></i>
                {{ submitting() ? 'Saving...' : campaignId() ? 'Update Draft' : 'Create as DRAFT' }}
              </button>

              <button
                type="button"
                class="btn btn-success"
                [disabled]="
                  submitting() ||
                  uploadingHeaderImage() ||
                  !isNameValid() ||
                  selectedGroupIds().length === 0 ||
                  isAudienceLocked() ||
                  (requiresHeaderImage() && !headerMediaAssetId())
                "
                (click)="saveDraft(true)"
              >
                <i class="fa-solid fa-camera me-1"></i>
                {{ submitting() ? 'Materializing...' : 'Save Draft & Materialize Audience' }}
              </button>
            </div>
          }
        </div>

        <div class="card-footer bg-white d-flex justify-content-between py-3">
          <button
            type="button"
            class="btn btn-outline-secondary btn-sm"
            [disabled]="step() === 1"
            (click)="goToStep(step() - 1)"
          >
            <i class="fa-solid fa-chevron-left me-1"></i>
            Previous
          </button>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            [disabled]="step() === 5"
            (click)="goToStep(step() + 1)"
          >
            Next
            <i class="fa-solid fa-chevron-right ms-1"></i>
          </button>
        </div>
      </div>
    }
  `,
})
export class CampaignWizardComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly campaignsApi = inject(CampaignsApiService);
  private readonly templatesApi = inject(TemplatesApiService);
  private readonly groupsApi = inject(GroupsApiService);
  private readonly destroyRef = inject(DestroyRef);

  readonly stepLabels = [
    'Basic Details',
    'Template Configuration',
    'Audience Selection',
    'Audience Preview',
    'Review',
  ];
  readonly exclusionReasonKeys = EXCLUSION_REASONS;

  readonly step = signal(1);
  readonly loadingInitial = signal(false);
  readonly previewing = signal(false);
  readonly submitting = signal(false);
  readonly error = signal<string | null>(null);
  readonly notice = signal<string | null>(null);

  readonly campaignId = signal<string | null>(null);
  readonly loadedCampaign = signal<CampaignDto | null>(null);
  readonly templates = signal<MessageTemplateDto[]>([]);
  readonly groups = signal<ContactGroupDto[]>([]);
  readonly selectedGroupIds = signal<string[]>([]);
  readonly previewResult = signal<CampaignAudiencePreviewDto | null>(null);

  name = '';
  description = '';
  campaignType: CampaignTypeDto = 'BROADCAST';
  scheduledAtLocal = '';
  readonly selectedTemplateId = signal('');
  readonly templateLanguageFilter = signal('');
  templateVariables: Record<number, string> = {};
  readonly headerMediaAssetId = signal<string | null>(null);
  readonly headerImageFilename = signal<string | null>(null);
  readonly headerImagePreviewUrl = signal<string | null>(null);
  readonly uploadingHeaderImage = signal(false);
  readonly headerImageError = signal<string | null>(null);
  filterConsentStatus: ContactConsentStatus | '' = '';
  filterSearch = '';
  filterSource = '';
  batchSize = 100;

  readonly filteredTemplates = computed(() => {
    const lang = this.templateLanguageFilter().trim().toLowerCase();
    if (!lang) return this.templates();
    return this.templates().filter((t) => t.language.toLowerCase().includes(lang));
  });

  readonly selectedTemplate = computed(() => {
    const id = this.selectedTemplateId();
    if (!id) return null;
    return this.templates().find((t) => t.id === id) ?? null;
  });

  readonly templatePreview = computed(() => parseTemplatePreview(this.selectedTemplate()));
  readonly requiresHeaderImage = computed(() => this.templatePreview().headerFormat === 'IMAGE');

  constructor() {
    this.destroyRef.onDestroy(() => {
      const url = this.headerImagePreviewUrl();
      if (url) {
        URL.revokeObjectURL(url);
      }
    });
  }

  ngOnInit(): void {
    const routeId = this.route.snapshot.paramMap.get('campaignId');
    this.loadingInitial.set(true);

    this.templatesApi
      .list({ pageSize: 100 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.templates.set(res.items),
        error: (err) => this.error.set(extractCampaignApiError(err, 'Failed to load templates.')),
      });

    this.groupsApi
      .list({ status: 'active', pageSize: 100 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.groups.set(res.items);
          if (!routeId) {
            this.loadingInitial.set(false);
          }
        },
        error: (err) => {
          this.error.set(extractCampaignApiError(err, 'Failed to load contact groups.'));
          if (!routeId) {
            this.loadingInitial.set(false);
          }
        },
      });

    if (routeId) {
      this.campaignId.set(routeId);
      this.campaignsApi
        .get(routeId)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (camp) => {
            this.applyLoadedCampaign(camp);
            this.loadingInitial.set(false);
          },
          error: (err) => {
            this.error.set(extractCampaignApiError(err, 'Failed to load campaign draft.'));
            this.loadingInitial.set(false);
          },
        });
    }
  }

  private applyLoadedCampaign(camp: CampaignDto): void {
    this.loadedCampaign.set(camp);
    this.name = camp.name;
    this.description = camp.description ?? '';
    this.campaignType = camp.campaignType;
    this.selectedTemplateId.set(camp.templateId ?? '');
    this.scheduledAtLocal = formatUtcIsoToLocalDateTimeInput(camp.scheduledAt);
    const audience = camp.config['audience'] as
      { groupIds?: unknown; filters?: Record<string, unknown> } | undefined;
    if (audience && Array.isArray(audience.groupIds)) {
      this.selectedGroupIds.set(audience.groupIds.map(String));
    }
    const vars = camp.config['templateVariables'] as Record<string, string> | undefined;
    if (vars) {
      const mapped: Record<number, string> = {};
      for (const [k, v] of Object.entries(vars)) {
        const idx = Number(k);
        if (Number.isInteger(idx) && typeof v === 'string') {
          mapped[idx] = v;
        }
      }
      this.templateVariables = mapped;
    }
    const existingHeaderMediaId = camp.config['headerMediaAssetId'];
    if (typeof existingHeaderMediaId === 'string' && existingHeaderMediaId.trim()) {
      this.headerMediaAssetId.set(existingHeaderMediaId.trim());
      this.headerImageFilename.set('Saved header image');
      this.campaignsApi
        .getMediaContentBlob(existingHeaderMediaId.trim())
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (blob) => {
            const prev = this.headerImagePreviewUrl();
            if (prev) URL.revokeObjectURL(prev);
            this.headerImagePreviewUrl.set(URL.createObjectURL(blob));
          },
          error: () => undefined,
        });
    }
  }

  isNameValid(): boolean {
    return this.name.trim().length > 0;
  }

  isAudienceLocked(): boolean {
    const camp = this.loadedCampaign();
    return camp !== null && camp.materializationStatus === 'COMPLETED';
  }

  isGroupSelected(groupId: string): boolean {
    return this.selectedGroupIds().includes(groupId);
  }

  onAudienceInputChanged(): void {
    this.previewResult.set(null);
  }

  toggleGroup(groupId: string): void {
    if (this.isAudienceLocked()) return;
    const current = this.selectedGroupIds();
    this.selectedGroupIds.set(
      current.includes(groupId) ? current.filter((id) => id !== groupId) : [...current, groupId],
    );
    this.onAudienceInputChanged();
  }

  onTemplateChanged(nextId?: string): void {
    if (nextId !== undefined) {
      this.selectedTemplateId.set(nextId);
    }
    this.templateVariables = {};
    if (!this.requiresHeaderImage()) {
      this.clearHeaderImage();
    }
  }

  onHeaderImageSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0] ?? null;
    if (input) {
      input.value = '';
    }
    if (!file) return;

    this.headerImageError.set(null);
    const mime = file.type.trim().toLowerCase();
    const name = file.name.trim().toLowerCase();
    const validType =
      mime === 'image/jpeg' ||
      mime === 'image/jpg' ||
      mime === 'image/png' ||
      ((!mime || mime === 'application/octet-stream') &&
        (name.endsWith('.jpg') || name.endsWith('.jpeg') || name.endsWith('.png')));
    if (!validType) {
      this.headerImageError.set('Unsupported image format. Only JPG, JPEG, or PNG is allowed.');
      return;
    }
    if (file.size <= 0) {
      this.headerImageError.set('Selected image file is empty.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      this.headerImageError.set('Header image exceeds the maximum allowed size of 5 MB.');
      return;
    }

    const localPreviewUrl = URL.createObjectURL(file);
    this.uploadingHeaderImage.set(true);
    this.campaignsApi
      .uploadHeaderImage(file)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (asset) => {
          this.uploadingHeaderImage.set(false);
          const prev = this.headerImagePreviewUrl();
          if (prev) URL.revokeObjectURL(prev);
          this.headerMediaAssetId.set(asset.id);
          this.headerImageFilename.set(asset.originalFilename ?? file.name);
          this.headerImagePreviewUrl.set(localPreviewUrl);
        },
        error: (err) => {
          this.uploadingHeaderImage.set(false);
          URL.revokeObjectURL(localPreviewUrl);
          this.headerImageError.set(extractCampaignApiError(err, 'Failed to upload header image.'));
        },
      });
  }

  clearHeaderImage(): void {
    const prev = this.headerImagePreviewUrl();
    if (prev) {
      URL.revokeObjectURL(prev);
    }
    this.headerMediaAssetId.set(null);
    this.headerImageFilename.set(null);
    this.headerImagePreviewUrl.set(null);
    this.headerImageError.set(null);
  }

  setTemplateVariable(idx: number, val: string): void {
    this.templateVariables = { ...this.templateVariables, [idx]: val };
  }

  hasMissingVariables(): boolean {
    return this.templatePreview().variableIndices.some(
      (idx) => !this.templateVariables[idx]?.trim(),
    );
  }

  reasonLabel(reason: CampaignExclusionReasonDto): string {
    return exclusionReasonLabel(reason);
  }

  goToStep(nextStep: number): void {
    if (nextStep < 1 || nextStep > 5) return;
    if (nextStep > 1 && !this.isNameValid()) {
      this.error.set('Campaign name is required before proceeding.');
      return;
    }
    this.error.set(null);
    this.step.set(nextStep);
  }

  private buildCampaignPayload(): {
    name: string;
    description: string | null;
    campaignType: CampaignTypeDto;
    templateId: string | null;
    scheduledAt: string | null;
    config?: Record<string, unknown>;
  } {
    const existingConfig = { ...(this.loadedCampaign()?.config ?? {}) };
    if (!this.requiresHeaderImage() || !this.headerMediaAssetId()) {
      delete existingConfig['headerMediaAssetId'];
    }
    const config: Record<string, unknown> = {
      ...existingConfig,
      ...(Object.keys(this.templateVariables).length > 0
        ? { templateVariables: this.templateVariables }
        : {}),
      ...(this.requiresHeaderImage() && this.headerMediaAssetId()
        ? { headerMediaAssetId: this.headerMediaAssetId() }
        : {}),
    };
    const scheduledIso =
      this.campaignType === 'SCHEDULED' && this.scheduledAtLocal.trim()
        ? parseLocalDateTimeInputToUtcIso(this.scheduledAtLocal)
        : null;

    return {
      name: this.name.trim(),
      description: this.description.trim() || null,
      campaignType: this.campaignType,
      templateId: this.selectedTemplateId() || null,
      scheduledAt: scheduledIso,
      ...(!this.loadedCampaign() || this.loadedCampaign()!.materializationStatus === 'NOT_STARTED'
        ? { config }
        : {}),
    };
  }

  private buildAudiencePayload() {
    return {
      groupIds: this.selectedGroupIds(),
      filters:
        this.filterConsentStatus || this.filterSearch.trim() || this.filterSource.trim()
          ? {
              ...(this.filterConsentStatus ? { consentStatus: this.filterConsentStatus } : {}),
              ...(this.filterSearch.trim() ? { search: this.filterSearch.trim() } : {}),
              ...(this.filterSource.trim() ? { source: this.filterSource.trim() } : {}),
            }
          : undefined,
      batchSize: Math.min(500, Math.max(10, Number(this.batchSize) || 100)),
    };
  }

  private ensureDraftSaved(afterSaved: (camp: CampaignDto) => void, onFail: () => void): void {
    if (
      this.campaignType === 'SCHEDULED' &&
      this.scheduledAtLocal.trim() &&
      parseLocalDateTimeInputToUtcIso(this.scheduledAtLocal) === null
    ) {
      onFail();
      this.error.set('Scheduled date & time is invalid.');
      return;
    }

    const payload = this.buildCampaignPayload();
    const existingId = this.campaignId();

    const obs = existingId
      ? this.campaignsApi.update(existingId, payload)
      : this.campaignsApi.create(payload);

    obs.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (camp) => {
        this.campaignId.set(camp.id);
        this.loadedCampaign.set(camp);
        afterSaved(camp);
      },
      error: (err) => {
        onFail();
        this.error.set(extractCampaignApiError(err, 'Failed to save campaign draft.'));
      },
    });
  }

  runPreview(): void {
    if (this.previewing() || this.selectedGroupIds().length === 0 || !this.isNameValid()) {
      return;
    }

    this.previewing.set(true);
    this.error.set(null);

    this.ensureDraftSaved(
      (camp) => {
        this.campaignsApi
          .previewAudience(camp.id, this.buildAudiencePayload())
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
      },
      () => this.previewing.set(false),
    );
  }

  saveDraft(andMaterialize: boolean): void {
    if (this.submitting() || this.uploadingHeaderImage() || !this.isNameValid()) {
      return;
    }
    if (andMaterialize && this.requiresHeaderImage() && !this.headerMediaAssetId()) {
      this.error.set('Upload a header image in Step 2 before materializing or scheduling.');
      return;
    }
    if (andMaterialize && this.selectedGroupIds().length === 0) {
      this.error.set('Select at least one contact group before materializing.');
      return;
    }

    this.submitting.set(true);
    this.error.set(null);
    this.notice.set(null);

    this.ensureDraftSaved(
      (camp) => {
        if (!andMaterialize) {
          this.submitting.set(false);
          this.notice.set(`Saved draft campaign "${camp.name}".`);
          void this.router.navigate(['/campaigns', camp.id]);
          return;
        }

        this.campaignsApi
          .materializeAudience(camp.id, this.buildAudiencePayload())
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: () => {
              this.submitting.set(false);
              void this.router.navigate(['/campaigns', camp.id]);
            },
            error: (err) => {
              this.submitting.set(false);
              this.error.set(extractCampaignApiError(err, 'Failed to materialize audience.'));
            },
          });
      },
      () => this.submitting.set(false),
    );
  }
}
