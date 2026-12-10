import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import {
  APP_COPY,
  formatStatusLabel,
  toSimpleUserError,
} from '../../core/config/app-copy.constants';
import { formatInrAmount, IstDatePipe } from '../../shared/pipes/ist-date.pipe';
import type {
  PlatformTenantDetail,
  PlatformTenantSummary,
  TenantOwnerSummary,
} from '../platform-admin.models';
import { PlatformAdminService } from '../platform-admin.service';
import { ReasonConfirmModalComponent } from './reason-confirm-modal.component';

@Component({
  selector: 'app-tenant-detail',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, ReasonConfirmModalComponent, IstDatePipe],
  template: `
    <div class="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-4">
      <div>
        <a
          routerLink="/platform-admin/tenants"
          class="small text-decoration-none d-inline-block mb-1"
        >
          <i class="fa-solid fa-arrow-left me-1"></i> Back to Manage Businesses
        </a>
        <h1 class="h3 mb-0">{{ tenant()?.name ?? copy.terms.businessDetails }}</h1>
      </div>
      @if (tenant(); as item) {
        <div class="d-flex flex-wrap gap-2">
          <button
            type="button"
            class="btn btn-success btn-sm"
            (click)="openAddOwnerForm()"
            [disabled]="item.status === 'DELETED'"
          >
            <i class="fa-solid fa-user-plus me-1"></i>
            Add New Owner
          </button>
          <a
            [routerLink]="['/platform-admin/tenants', item.id, 'memberships']"
            class="btn btn-outline-secondary btn-sm"
          >
            <i class="fa-solid fa-users me-1"></i>
            Manage Team ({{ item.membershipStats.total }})
          </a>
          @if (item.status === 'ACTIVE') {
            <button
              type="button"
              class="btn btn-danger btn-sm"
              (click)="openStatusModal('SUSPENDED')"
            >
              Turn Off Business
            </button>
          } @else if (item.status === 'SUSPENDED') {
            <button
              type="button"
              class="btn btn-success btn-sm"
              (click)="openStatusModal('ACTIVE')"
            >
              Turn On Business
            </button>
          }
        </div>
      }
    </div>

    @if (successMessage()) {
      <div
        class="alert alert-success alert-dismissible d-flex justify-content-between align-items-center"
        role="status"
      >
        <span><i class="fa-solid fa-circle-check me-2"></i>{{ successMessage() }}</span>
        <button
          type="button"
          class="btn-close"
          aria-label="Close"
          (click)="successMessage.set(null)"
        ></button>
      </div>
    }

    @if (loading()) {
      <div class="text-center py-5">
        <div class="spinner-border text-success" role="status"></div>
        <p class="text-muted small mt-2">Loading business details...</p>
      </div>
    } @else if (errorMessage()) {
      <div
        class="alert alert-danger d-flex justify-content-between align-items-center"
        role="alert"
      >
        <span><i class="fa-solid fa-triangle-exclamation me-2"></i>{{ errorMessage() }}</span>
        <button type="button" class="btn btn-outline-danger btn-sm" (click)="loadDetails()">
          Try Again
        </button>
      </div>
    } @else if (tenant(); as item) {
      <div class="row g-3 mb-3">
        <div class="col-lg-6">
          <div class="card border-0 shadow-sm h-100">
            <div class="card-header bg-white fw-semibold">Business Details</div>
            <div class="card-body">
              <dl class="row mb-0 small">
                <dt class="col-sm-5 text-muted">Business Name</dt>
                <dd class="col-sm-7 fw-semibold">{{ item.name }}</dd>

                <dt class="col-sm-5 text-muted">Business ID (Tenant ID)</dt>
                <dd class="col-sm-7">
                  <code>{{ item.id }}</code>
                </dd>

                <dt class="col-sm-5 text-muted">Short Code (Slug)</dt>
                <dd class="col-sm-7">
                  <code>{{ item.slug }}</code>
                </dd>

                <dt class="col-sm-5 text-muted">Business Status</dt>
                <dd class="col-sm-7">
                  <span
                    class="badge"
                    [class.text-bg-success]="item.status === 'ACTIVE'"
                    [class.text-bg-warning]="item.status === 'SUSPENDED'"
                    [class.text-bg-secondary]="item.status === 'DELETED'"
                  >
                    {{ statusLabel(item.status) }}
                  </span>
                </dd>

                <dt class="col-sm-5 text-muted">Total Members</dt>
                <dd class="col-sm-7 fw-semibold">{{ item.membershipStats.total }}</dd>

                <dt class="col-sm-5 text-muted">Subscription Plan</dt>
                <dd class="col-sm-7">
                  {{ item.subscription?.plan?.name ?? item.plan?.name ?? 'Default Plan' }}
                </dd>

                <dt class="col-sm-5 text-muted">Subscription Status</dt>
                <dd class="col-sm-7">
                  @if (item.subscription; as sub) {
                    <span class="badge text-bg-light border text-dark">
                      {{ statusLabel(sub.status) }}
                    </span>
                  } @else {
                    <span class="text-muted">No active plan</span>
                  }
                </dd>

                <dt class="col-sm-5 text-muted">WhatsApp Connection</dt>
                <dd class="col-sm-7">
                  @if (item.whatsappConnection; as wa) {
                    <span
                      class="badge"
                      [class.text-bg-success]="wa.status === 'CONNECTED'"
                      [class.text-bg-warning]="
                        wa.status === 'PENDING' || wa.status === 'ACTION_REQUIRED'
                      "
                      [class.text-bg-secondary]="wa.status === 'DISCONNECTED'"
                    >
                      {{ statusLabel(wa.status) }}
                    </span>
                    <div class="text-muted mt-1">
                      {{ wa.displayName }}
                      @if (wa.primaryPhoneNumber) {
                        · {{ wa.primaryPhoneNumber }}
                      }
                    </div>
                  } @else {
                    <span class="badge text-bg-secondary">Not Connected</span>
                  }
                </dd>

                <dt class="col-sm-5 text-muted">Created On</dt>
                <dd class="col-sm-7">{{ item.createdAt | istDate: 'datetime' }}</dd>
              </dl>
            </div>
          </div>
        </div>

        <div class="col-lg-6">
          <div class="card border-0 shadow-sm mb-3">
            <div class="card-header bg-white fw-semibold">Current Business Owner</div>
            <div class="card-body">
              @if (primaryOwner(); as owner) {
                <dl class="row mb-0 small">
                  <dt class="col-sm-5 text-muted">Current Owner Name</dt>
                  <dd class="col-sm-7 fw-semibold">{{ owner.name }}</dd>

                  <dt class="col-sm-5 text-muted">Current Owner Email</dt>
                  <dd class="col-sm-7">{{ owner.email }}</dd>

                  <dt class="col-sm-5 text-muted">Owner Account Status</dt>
                  <dd class="col-sm-7">
                    <span
                      class="badge"
                      [class.text-bg-success]="owner.accountStatus === 'ACTIVE'"
                      [class.text-bg-warning]="owner.accountStatus === 'PENDING_VERIFICATION'"
                      [class.text-bg-danger]="owner.accountStatus === 'SUSPENDED'"
                    >
                      {{ statusLabel(owner.accountStatus) }}
                    </span>
                  </dd>

                  <dt class="col-sm-5 text-muted">Owner Created On</dt>
                  <dd class="col-sm-7">{{ owner.userCreatedAt | istDate: 'datetime' }}</dd>
                </dl>
              } @else {
                <div class="text-muted small">
                  No business owner is assigned yet. Click <strong>Add New Owner</strong> to assign
                  one.
                </div>
              }
            </div>
          </div>

          <div class="card border-0 shadow-sm mb-3">
            <div class="card-header bg-white fw-semibold">Team Summary</div>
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
                <div class="small text-muted">Turned Off</div>
              </div>
              <div>
                <div class="fs-4 fw-bold text-info">{{ item.membershipStats.invited }}</div>
                <div class="small text-muted">Invited</div>
              </div>
            </div>
          </div>

          <div class="card border-0 shadow-sm">
            <div class="card-header bg-white fw-semibold">Plan & Usage Summary</div>
            <div class="card-body small">
              @if (item.subscription; as sub) {
                <p class="mb-2">
                  <strong>{{ sub.plan.name }}</strong> ({{ statusLabel(sub.status) }}) ·
                  {{ formatPlanPrice(sub.plan.priceCents, sub.plan.currency) }}
                </p>
                <p class="text-muted mb-0">
                  Period: {{ sub.periodStart | istDate: 'date' }} –
                  {{ sub.periodEnd | istDate: 'date' }}
                </p>
              } @else {
                <p class="text-muted mb-2">No active plan record found.</p>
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

      <div class="card border-0 shadow-sm mb-3">
        <div class="card-header bg-white d-flex justify-content-between align-items-center">
          <span class="fw-semibold">Business Owners</span>
          <button
            type="button"
            class="btn btn-outline-success btn-sm"
            (click)="openAddOwnerForm()"
            [disabled]="item.status === 'DELETED'"
          >
            <i class="fa-solid fa-user-plus me-1"></i>
            Add New Owner
          </button>
        </div>
        @if (!item.owners || item.owners.length === 0) {
          <div class="card-body text-center text-muted py-4 small">
            No owners found for this business workspace.
          </div>
        } @else {
          <div class="table-responsive">
            <table class="table table-hover align-middle mb-0">
              <thead class="table-light">
                <tr>
                  <th>Owner Name</th>
                  <th>Email</th>
                  <th>Account Status</th>
                  <th>Access Status</th>
                  <th>Created On</th>
                  <th class="text-end">Actions</th>
                </tr>
              </thead>
              <tbody>
                @for (owner of item.owners; track owner.membershipId) {
                  <tr>
                    <td class="fw-semibold">{{ owner.name }}</td>
                    <td>{{ owner.email }}</td>
                    <td>
                      <span
                        class="badge"
                        [class.text-bg-success]="owner.accountStatus === 'ACTIVE'"
                        [class.text-bg-warning]="owner.accountStatus === 'PENDING_VERIFICATION'"
                        [class.text-bg-danger]="owner.accountStatus === 'SUSPENDED'"
                      >
                        {{ statusLabel(owner.accountStatus) }}
                      </span>
                    </td>
                    <td>
                      <span
                        class="badge"
                        [class.text-bg-success]="owner.membershipStatus === 'ACTIVE'"
                        [class.text-bg-warning]="owner.membershipStatus === 'SUSPENDED'"
                        [class.text-bg-info]="owner.membershipStatus === 'INVITED'"
                      >
                        {{ statusLabel(owner.membershipStatus) }}
                      </span>
                    </td>
                    <td class="small text-muted">
                      {{ owner.userCreatedAt | istDate: 'datetime' }}
                    </td>
                    <td class="text-end">
                      <div class="btn-group btn-group-sm">
                        <button
                          type="button"
                          class="btn btn-outline-primary"
                          (click)="openChangeOwnerModal(owner)"
                        >
                          Change Owner
                        </button>
                        <button
                          type="button"
                          class="btn btn-outline-danger"
                          [disabled]="isFinalActiveOwner(owner, item.owners)"
                          [title]="
                            isFinalActiveOwner(owner, item.owners)
                              ? 'Assign a replacement owner before removing the last owner.'
                              : 'Remove Owner'
                          "
                          (click)="openRemoveOwnerModal(owner)"
                        >
                          Remove Owner
                        </button>
                      </div>
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </div>
        }
      </div>
    }

    @if (showAddOwnerModal()) {
      <div
        class="modal d-block bg-dark bg-opacity-50"
        tabindex="-1"
        role="dialog"
        aria-modal="true"
      >
        <div class="modal-dialog modal-dialog-centered">
          <div class="modal-content">
            <div class="modal-header">
              <h5 class="modal-title">Add New Owner</h5>
              <button
                type="button"
                class="btn-close"
                aria-label="Close"
                [disabled]="ownerMutating()"
                (click)="showAddOwnerModal.set(false)"
              ></button>
            </div>
            <form (ngSubmit)="submitAddOwner()">
              <div class="modal-body">
                <p class="small text-muted">
                  Add a Business Owner for a workspace. New users receive a secure password setup
                  link instead of a plain-text password.
                </p>
                @if (ownerModalError()) {
                  <div class="alert alert-danger small py-2" role="alert">
                    {{ ownerModalError() }}
                  </div>
                }
                <div class="mb-3">
                  <label for="owner-workspace" class="form-label small fw-semibold">
                    Business Workspace
                  </label>
                  <select
                    id="owner-workspace"
                    name="targetWorkspaceId"
                    class="form-select form-select-sm"
                    [(ngModel)]="addOwnerForm.targetTenantId"
                  >
                    @for (ws of workspaceOptions(); track ws.id) {
                      <option [value]="ws.id">{{ ws.name }} ({{ ws.slug }})</option>
                    }
                  </select>
                </div>
                <div class="mb-3">
                  <label for="owner-name" class="form-label small fw-semibold">Full Name</label>
                  <input
                    id="owner-name"
                    name="ownerName"
                    type="text"
                    class="form-control form-control-sm"
                    required
                    placeholder="e.g. Rajesh Sharma"
                    [(ngModel)]="addOwnerForm.name"
                  />
                </div>
                <div class="mb-3">
                  <label for="owner-email" class="form-label small fw-semibold">
                    Email Address
                  </label>
                  <input
                    id="owner-email"
                    name="ownerEmail"
                    type="email"
                    class="form-control form-control-sm"
                    required
                    placeholder="owner@business.in"
                    [(ngModel)]="addOwnerForm.email"
                  />
                </div>
                <div class="row g-2 mb-3">
                  <div class="col-md-6">
                    <label for="owner-mobile" class="form-label small fw-semibold">
                      Mobile Number (Optional)
                    </label>
                    <input
                      id="owner-mobile"
                      name="ownerMobile"
                      type="text"
                      class="form-control form-control-sm"
                      placeholder="+91 9876543210"
                      [(ngModel)]="addOwnerForm.mobileNumber"
                    />
                  </div>
                  <div class="col-md-6">
                    <label for="owner-status" class="form-label small fw-semibold">
                      Account Status
                    </label>
                    <select
                      id="owner-status"
                      name="ownerAccountStatus"
                      class="form-select form-select-sm"
                      [(ngModel)]="addOwnerForm.accountStatus"
                    >
                      <option value="ACTIVE">Active</option>
                      <option value="PENDING_VERIFICATION">Waiting for Verification</option>
                    </select>
                  </div>
                </div>
                <div>
                  <label for="add-owner-reason" class="form-label small fw-semibold">
                    Reason for Audit Log
                  </label>
                  <textarea
                    id="add-owner-reason"
                    name="addOwnerReason"
                    rows="2"
                    class="form-control form-control-sm"
                    required
                    placeholder="e.g. Onboarding primary business owner"
                    [(ngModel)]="addOwnerForm.reason"
                  ></textarea>
                </div>
              </div>
              <div class="modal-footer">
                <button
                  type="button"
                  class="btn btn-outline-secondary btn-sm"
                  [disabled]="ownerMutating()"
                  (click)="showAddOwnerModal.set(false)"
                >
                  Cancel
                </button>
                <button type="submit" class="btn btn-success btn-sm" [disabled]="ownerMutating()">
                  {{ ownerMutating() ? 'Saving...' : 'Add New Owner' }}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    }

    @if (changeOwnerTarget(); as currentOwner) {
      <div
        class="modal d-block bg-dark bg-opacity-50"
        tabindex="-1"
        role="dialog"
        aria-modal="true"
      >
        <div class="modal-dialog modal-dialog-centered">
          <div class="modal-content">
            <div class="modal-header">
              <h5 class="modal-title">Change Owner</h5>
              <button
                type="button"
                class="btn-close"
                aria-label="Close"
                [disabled]="ownerMutating()"
                (click)="changeOwnerTarget.set(null)"
              ></button>
            </div>
            <form (ngSubmit)="submitChangeOwner()">
              <div class="modal-body">
                <p class="small text-muted">
                  Transfer ownership from <strong>{{ currentOwner.name }}</strong> ({{
                    currentOwner.email
                  }}) to another verified user. All business data, contacts, messages, and WhatsApp
                  settings will remain safe.
                </p>
                @if (ownerModalError()) {
                  <div class="alert alert-danger small py-2" role="alert">
                    {{ ownerModalError() }}
                  </div>
                }
                <div class="mb-3">
                  <label for="new-owner-email" class="form-label small fw-semibold">
                    New Owner Email Address
                  </label>
                  <input
                    id="new-owner-email"
                    name="toUserEmail"
                    type="email"
                    class="form-control form-control-sm"
                    required
                    placeholder="newowner@business.in"
                    [(ngModel)]="changeOwnerForm.toUserEmail"
                  />
                </div>
                <div class="mb-3">
                  <label for="prev-owner-action" class="form-label small fw-semibold">
                    Previous Owner Access After Transfer
                  </label>
                  <select
                    id="prev-owner-action"
                    name="previousOwnerAction"
                    class="form-select form-select-sm"
                    [(ngModel)]="changeOwnerForm.previousOwnerAction"
                  >
                    <option value="DEMOTE_TO_AGENT">Keep in workspace as Staff (Agent)</option>
                    <option value="REMOVE">Remove access from this business workspace</option>
                  </select>
                </div>
                <div class="mb-3">
                  <label for="change-owner-reason" class="form-label small fw-semibold">
                    Reason for Audit Log
                  </label>
                  <textarea
                    id="change-owner-reason"
                    name="changeOwnerReason"
                    rows="2"
                    class="form-control form-control-sm"
                    required
                    placeholder="e.g. Ownership transferred to new director"
                    [(ngModel)]="changeOwnerForm.reason"
                  ></textarea>
                </div>
                <div class="form-check small">
                  <input
                    id="confirm-transfer"
                    name="confirmTransfer"
                    type="checkbox"
                    class="form-check-input"
                    [(ngModel)]="changeOwnerForm.confirmed"
                  />
                  <label for="confirm-transfer" class="form-check-label">
                    I confirm transferring Business Owner permissions to this user.
                  </label>
                </div>
              </div>
              <div class="modal-footer">
                <button
                  type="button"
                  class="btn btn-outline-secondary btn-sm"
                  [disabled]="ownerMutating()"
                  (click)="changeOwnerTarget.set(null)"
                >
                  Cancel
                </button>
                <button type="submit" class="btn btn-primary btn-sm" [disabled]="ownerMutating()">
                  {{ ownerMutating() ? 'Transferring...' : 'Confirm Change Owner' }}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    }

    <app-reason-confirm-modal
      [open]="pendingStatus() !== null"
      [title]="pendingStatus() === 'SUSPENDED' ? 'Turn Off Business' : 'Turn On Business'"
      [description]="
        pendingStatus() === 'SUSPENDED'
          ? 'Please enter a reason to turn off this business workspace.'
          : 'Please enter a reason to turn on this business workspace.'
      "
      [confirmLabel]="pendingStatus() === 'SUSPENDED' ? 'Turn Off Business' : 'Turn On Business'"
      [destructive]="pendingStatus() === 'SUSPENDED'"
      [busy]="mutating()"
      [errorMessage]="modalError()"
      (cancelled)="pendingStatus.set(null)"
      (confirmed)="confirmStatusChange($event)"
    />

    <app-reason-confirm-modal
      [open]="removeOwnerTarget() !== null"
      title="Remove Owner"
      [description]="copy.messages.removeOwnerConfirm"
      confirmLabel="Remove Owner"
      [destructive]="true"
      [busy]="ownerMutating()"
      [errorMessage]="ownerModalError()"
      (cancelled)="removeOwnerTarget.set(null)"
      (confirmed)="confirmRemoveOwner($event)"
    />
  `,
})
export class TenantDetailComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly service = inject(PlatformAdminService);

  readonly copy = APP_COPY;
  readonly loading = signal(true);
  readonly errorMessage = signal<string | null>(null);
  readonly successMessage = signal<string | null>(null);
  readonly tenant = signal<PlatformTenantDetail | null>(null);
  readonly workspaceOptions = signal<PlatformTenantSummary[]>([]);

  readonly pendingStatus = signal<'ACTIVE' | 'SUSPENDED' | null>(null);
  readonly mutating = signal(false);
  readonly modalError = signal<string | null>(null);

  readonly showAddOwnerModal = signal(false);
  readonly changeOwnerTarget = signal<TenantOwnerSummary | null>(null);
  readonly removeOwnerTarget = signal<TenantOwnerSummary | null>(null);
  readonly ownerMutating = signal(false);
  readonly ownerModalError = signal<string | null>(null);

  addOwnerForm = {
    targetTenantId: '',
    name: '',
    email: '',
    mobileNumber: '',
    accountStatus: 'ACTIVE' as 'ACTIVE' | 'PENDING_VERIFICATION',
    reason: '',
  };

  changeOwnerForm = {
    toUserEmail: '',
    previousOwnerAction: 'DEMOTE_TO_AGENT' as 'DEMOTE_TO_AGENT' | 'REMOVE',
    reason: '',
    confirmed: false,
  };

  private tenantId = '';

  ngOnInit(): void {
    this.tenantId = this.route.snapshot.paramMap.get('tenantId') ?? '';
    this.loadDetails();
  }

  primaryOwner(): TenantOwnerSummary | null {
    const owners = this.tenant()?.owners;
    if (!owners || owners.length === 0) {
      return null;
    }
    return owners.find((o) => o.membershipStatus === 'ACTIVE') ?? owners[0] ?? null;
  }

  isFinalActiveOwner(owner: TenantOwnerSummary, owners: TenantOwnerSummary[]): boolean {
    if (owner.membershipStatus !== 'ACTIVE') {
      return false;
    }
    return owners.filter((o) => o.membershipStatus === 'ACTIVE').length <= 1;
  }

  statusLabel(status: string): string {
    return formatStatusLabel(status);
  }

  formatPlanPrice(priceCents: number, currency: string): string {
    const amount = priceCents / 100;
    if (currency.toUpperCase() === 'INR') {
      return formatInrAmount(amount);
    }
    return `${currency.toUpperCase()} ${amount.toFixed(2)}`;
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
        this.errorMessage.set(this.extractError(err, 'Could not load business details.'));
      },
    });
  }

  openAddOwnerForm(): void {
    const current = this.tenant();
    this.ownerModalError.set(null);
    this.addOwnerForm = {
      targetTenantId: current?.id ?? this.tenantId,
      name: '',
      email: '',
      mobileNumber: '',
      accountStatus: 'ACTIVE',
      reason: '',
    };
    if (current) {
      this.workspaceOptions.set([current]);
    }
    this.service.listTenants({ page: 1, pageSize: 50 }).subscribe({
      next: (res) => {
        if (res.items.length > 0) {
          this.workspaceOptions.set(res.items);
        }
      },
      error: () => {
        // Keep current workspace option if list fails
      },
    });
    this.showAddOwnerModal.set(true);
  }

  submitAddOwner(): void {
    if (this.ownerMutating()) {
      return;
    }
    const name = this.addOwnerForm.name.trim();
    const email = this.addOwnerForm.email.trim();
    const reason = this.addOwnerForm.reason.trim();
    const mobileNumber = this.addOwnerForm.mobileNumber.trim();

    if (name.length < 2) {
      this.ownerModalError.set('Please enter the owner full name (at least 2 characters).');
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      this.ownerModalError.set('Please enter a valid email address.');
      return;
    }
    if (mobileNumber && !/^\+?[0-9\s\-()]{7,20}$/.test(mobileNumber)) {
      this.ownerModalError.set('Please enter a valid mobile number.');
      return;
    }
    if (reason.length < 5) {
      this.ownerModalError.set('Please enter a reason (at least 5 characters) for the audit log.');
      return;
    }

    this.ownerMutating.set(true);
    this.ownerModalError.set(null);

    const targetId = this.addOwnerForm.targetTenantId || this.tenantId;
    this.service
      .addTenantOwner(targetId, {
        name,
        email,
        ...(mobileNumber ? { mobileNumber } : {}),
        accountStatus: this.addOwnerForm.accountStatus,
        reason,
      })
      .subscribe({
        next: (res) => {
          this.ownerMutating.set(false);
          this.showAddOwnerModal.set(false);
          this.successMessage.set(
            res.existingUserReused
              ? `${res.owner.name} (${res.owner.email}) has been added as Business Owner.`
              : `${res.owner.name} (${res.owner.email}) has been added as Business Owner. A secure password setup link was generated.`,
          );
          this.loadDetails();
        },
        error: (err: unknown) => {
          this.ownerMutating.set(false);
          this.ownerModalError.set(this.extractError(err, 'Could not add business owner.'));
        },
      });
  }

  openChangeOwnerModal(owner: TenantOwnerSummary): void {
    this.ownerModalError.set(null);
    this.changeOwnerForm = {
      toUserEmail: '',
      previousOwnerAction: 'DEMOTE_TO_AGENT',
      reason: '',
      confirmed: false,
    };
    this.changeOwnerTarget.set(owner);
  }

  submitChangeOwner(): void {
    const currentOwner = this.changeOwnerTarget();
    if (!currentOwner || this.ownerMutating()) {
      return;
    }
    const toUserEmail = this.changeOwnerForm.toUserEmail.trim();
    const reason = this.changeOwnerForm.reason.trim();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toUserEmail)) {
      this.ownerModalError.set('Please enter a valid email address for the new owner.');
      return;
    }
    if (reason.length < 5) {
      this.ownerModalError.set('Please enter a reason (at least 5 characters) for the audit log.');
      return;
    }
    if (!this.changeOwnerForm.confirmed) {
      this.ownerModalError.set('Please tick the confirmation box to transfer ownership.');
      return;
    }

    this.ownerMutating.set(true);
    this.ownerModalError.set(null);

    this.service
      .transferOwnership(this.tenantId, {
        fromMembershipId: currentOwner.membershipId,
        toUserEmail,
        previousOwnerAction: this.changeOwnerForm.previousOwnerAction,
        reason,
      })
      .subscribe({
        next: (res) => {
          this.ownerMutating.set(false);
          this.changeOwnerTarget.set(null);
          this.successMessage.set(
            `Ownership transferred to ${res.newOwner.name} (${res.newOwner.email}).`,
          );
          this.loadDetails();
        },
        error: (err: unknown) => {
          this.ownerMutating.set(false);
          this.ownerModalError.set(this.extractError(err, 'Could not transfer ownership.'));
        },
      });
  }

  openRemoveOwnerModal(owner: TenantOwnerSummary): void {
    this.ownerModalError.set(null);
    this.removeOwnerTarget.set(owner);
  }

  confirmRemoveOwner(reason: string): void {
    const target = this.removeOwnerTarget();
    if (!target || this.ownerMutating()) {
      return;
    }
    this.ownerMutating.set(true);
    this.ownerModalError.set(null);

    this.service.removeTenantOwner(this.tenantId, target.membershipId, reason).subscribe({
      next: () => {
        this.ownerMutating.set(false);
        this.removeOwnerTarget.set(null);
        this.successMessage.set(
          `${target.name} (${target.email}) was removed as Business Owner. Business data remains safe.`,
        );
        this.loadDetails();
      },
      error: (err: unknown) => {
        this.ownerMutating.set(false);
        this.ownerModalError.set(this.extractError(err, 'Could not remove business owner.'));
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
        this.modalError.set(this.extractError(err, 'Could not update business status.'));
      },
    });
  }

  private extractError(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse) {
      return toSimpleUserError(err.error?.error?.message, fallback);
    }
    return fallback;
  }
}
