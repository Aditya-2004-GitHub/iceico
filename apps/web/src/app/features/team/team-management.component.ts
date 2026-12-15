import { Component, computed, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { HttpErrorResponse } from '@angular/common/http';
import { AuthService } from '../../core/services/auth.service';
import { IstDatePipe } from '../../shared/pipes/ist-date.pipe';
import {
  type TeamInvitationItem,
  type TeamMemberItem,
  type TeamRoleItem,
  TeamService,
} from './team.service';

@Component({
  selector: 'app-team-management',
  standalone: true,
  imports: [FormsModule, IstDatePipe],
  template: `
    <div class="container-fluid py-3">
      <div class="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
        <div>
          <h1 class="h4 fw-bold mb-1">
            <i class="fa-solid fa-users-gear text-success me-2"></i>Team Management
          </h1>
          <p class="text-muted small mb-0">
            Invite employees, manage workspace roles, and control conversation access.
          </p>
        </div>
        <button
          type="button"
          class="btn btn-outline-secondary btn-sm"
          [disabled]="loading()"
          (click)="loadAll()"
        >
          <i class="fa-solid fa-rotate me-1"></i>Refresh
        </button>
      </div>

      @if (errorMessage()) {
        <div class="alert alert-danger py-2 small" role="alert">{{ errorMessage() }}</div>
      }
      @if (successMessage()) {
        <div class="alert alert-success py-2 small" role="status">{{ successMessage() }}</div>
      }

      @if (canManageTeam()) {
        <div class="card shadow-sm mb-4">
          <div class="card-header bg-white fw-semibold">
            <i class="fa-solid fa-user-plus text-success me-2"></i>Invite Team Member
          </div>
          <div class="card-body">
            <form class="row g-2 align-items-end" (ngSubmit)="submitInvite()">
              <div class="col-12 col-md-4">
                <label for="inviteEmail" class="form-label small fw-semibold mb-1"
                  >Employee Email <span class="text-danger">*</span></label
                >
                <input
                  id="inviteEmail"
                  type="email"
                  class="form-control form-control-sm"
                  placeholder="employee@company.com"
                  name="inviteEmail"
                  [(ngModel)]="inviteEmail"
                  required
                />
              </div>
              <div class="col-12 col-md-3">
                <label for="inviteName" class="form-label small fw-semibold mb-1"
                  >Employee Name (optional)</label
                >
                <input
                  id="inviteName"
                  type="text"
                  class="form-control form-control-sm"
                  placeholder="Priya Sharma"
                  name="inviteName"
                  [(ngModel)]="inviteName"
                />
              </div>
              <div class="col-12 col-md-3">
                <label for="inviteRole" class="form-label small fw-semibold mb-1"
                  >Role <span class="text-danger">*</span></label
                >
                <select
                  id="inviteRole"
                  class="form-select form-select-sm"
                  name="inviteRoleId"
                  [(ngModel)]="inviteRoleId"
                  required
                >
                  <option value="">Select role...</option>
                  @for (role of assignableRoles(); track role.id) {
                    <option [value]="role.id">{{ role.name }}</option>
                  }
                </select>
              </div>
              <div class="col-12 col-md-2">
                <button
                  type="submit"
                  class="btn btn-success btn-sm w-100"
                  [disabled]="submittingInvite() || !inviteEmail.trim() || !inviteRoleId"
                >
                  <i class="fa-solid fa-paper-plane me-1"></i>
                  {{ submittingInvite() ? 'Sending...' : 'Send Invite' }}
                </button>
              </div>
            </form>
            @if (selectedInviteRole(); as selRole) {
              <div class="small text-muted mt-2">
                <strong>{{ selRole.name }}</strong> permissions:
                {{ selRole.permissions.join(', ') }}
              </div>
            }
          </div>
        </div>
      }

      <div class="card shadow-sm mb-4">
        <div
          class="card-header bg-white fw-semibold d-flex justify-content-between align-items-center"
        >
          <span><i class="fa-solid fa-id-badge text-success me-2"></i>Team Members</span>
          <span class="badge text-bg-light">{{ members().length }}</span>
        </div>
        <div class="table-responsive">
          <table class="table table-sm table-hover align-middle mb-0">
            <thead class="table-light">
              <tr>
                <th>Employee</th>
                <th>Role</th>
                <th>Assigned Chats</th>
                <th>Status</th>
                @if (canManageTeam()) {
                  <th class="text-end">Actions</th>
                }
              </tr>
            </thead>
            <tbody>
              @for (member of members(); track member.membershipId) {
                <tr>
                  <td>
                    <div class="fw-semibold">{{ member.name }}</div>
                    <div class="small text-muted">{{ member.email }}</div>
                  </td>
                  <td>
                    @if (
                      canManageTeam() && !isSelf(member) && member.membershipStatus === 'ACTIVE'
                    ) {
                      <select
                        class="form-select form-select-sm"
                        style="max-width: 180px"
                        [ngModel]="member.roleId"
                        [disabled]="busyMembershipId() === member.membershipId"
                        (ngModelChange)="changeRole(member, $event)"
                      >
                        @for (role of assignableRoles(); track role.id) {
                          <option [value]="role.id">{{ role.name }}</option>
                        }
                      </select>
                    } @else {
                      <span class="badge text-bg-secondary">{{ member.roleName }}</span>
                    }
                  </td>
                  <td>{{ member.assignedConversationsCount }}</td>
                  <td>
                    @switch (member.membershipStatus) {
                      @case ('ACTIVE') {
                        <span class="badge text-bg-success">Active</span>
                      }
                      @case ('INVITED') {
                        <span class="badge text-bg-warning">Invitation Pending</span>
                      }
                      @default {
                        <span class="badge text-bg-danger">Deactivated</span>
                      }
                    }
                  </td>
                  @if (canManageTeam()) {
                    <td class="text-end">
                      @if (!isSelf(member) && member.membershipStatus === 'ACTIVE') {
                        <button
                          type="button"
                          class="btn btn-outline-danger btn-sm"
                          [disabled]="busyMembershipId() === member.membershipId"
                          (click)="deactivate(member)"
                        >
                          Deactivate
                        </button>
                      }
                    </td>
                  }
                </tr>
              } @empty {
                <tr>
                  <td [attr.colspan]="canManageTeam() ? 5 : 4" class="text-center text-muted py-3">
                    No team members found.
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>
      </div>

      <div class="card shadow-sm">
        <div
          class="card-header bg-white fw-semibold d-flex justify-content-between align-items-center"
        >
          <span><i class="fa-solid fa-envelope-open-text text-success me-2"></i>Invitations</span>
          <span class="badge text-bg-light">{{ invitations().length }}</span>
        </div>
        <div class="table-responsive">
          <table class="table table-sm table-hover align-middle mb-0">
            <thead class="table-light">
              <tr>
                <th>Invitee</th>
                <th>Role</th>
                <th>Status</th>
                <th>Expires</th>
                @if (canManageTeam()) {
                  <th class="text-end">Actions</th>
                }
              </tr>
            </thead>
            <tbody>
              @for (inv of invitations(); track inv.id) {
                <tr>
                  <td>
                    <div class="fw-semibold">{{ inv.name || inv.email }}</div>
                    @if (inv.name) {
                      <div class="small text-muted">{{ inv.email }}</div>
                    }
                  </td>
                  <td>{{ inv.roleName }}</td>
                  <td>
                    @switch (inv.status) {
                      @case ('PENDING') {
                        <span class="badge text-bg-warning">Invitation Pending</span>
                      }
                      @case ('ACCEPTED') {
                        <span class="badge text-bg-success">Active</span>
                      }
                      @case ('EXPIRED') {
                        <span class="badge text-bg-secondary">Expired</span>
                      }
                      @case ('REVOKED') {
                        <span class="badge text-bg-danger">Revoked</span>
                      }
                    }
                  </td>
                  <td class="small text-muted">{{ inv.expiresAt | istDate }}</td>
                  @if (canManageTeam()) {
                    <td class="text-end">
                      <div class="d-inline-flex gap-1">
                        @if (inv.status === 'PENDING' || inv.status === 'EXPIRED') {
                          <button
                            type="button"
                            class="btn btn-outline-primary btn-sm"
                            [disabled]="busyInvitationId() === inv.id"
                            (click)="resend(inv)"
                          >
                            Resend
                          </button>
                        }
                        @if (inv.status === 'PENDING') {
                          <button
                            type="button"
                            class="btn btn-outline-danger btn-sm"
                            [disabled]="busyInvitationId() === inv.id"
                            (click)="revoke(inv)"
                          >
                            Revoke
                          </button>
                        }
                      </div>
                    </td>
                  }
                </tr>
              } @empty {
                <tr>
                  <td [attr.colspan]="canManageTeam() ? 5 : 4" class="text-center text-muted py-3">
                    No invitations sent yet.
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `,
})
export class TeamManagementComponent implements OnInit {
  private readonly teamService = inject(TeamService);
  private readonly authService = inject(AuthService);

  readonly loading = signal(false);
  readonly submittingInvite = signal(false);
  readonly busyMembershipId = signal<string | null>(null);
  readonly busyInvitationId = signal<string | null>(null);
  readonly errorMessage = signal<string | null>(null);
  readonly successMessage = signal<string | null>(null);

  readonly roles = signal<TeamRoleItem[]>([]);
  readonly members = signal<TeamMemberItem[]>([]);
  readonly invitations = signal<TeamInvitationItem[]>([]);

  inviteEmail = '';
  inviteName = '';
  inviteRoleId = '';

  readonly canManageTeam = computed(() => this.authService.hasPermission('team:manage'));
  readonly assignableRoles = computed(() => {
    const actorPerms = new Set(this.authService.user()?.activeTenantPermissions ?? []);
    return this.roles().filter((r) => r.permissions.every((p) => actorPerms.has(p)));
  });

  readonly selectedInviteRole = computed(
    () => this.roles().find((r) => r.id === this.inviteRoleId) ?? null,
  );

  ngOnInit(): void {
    this.loadAll();
  }

  isSelf(member: TeamMemberItem): boolean {
    return member.userId === this.authService.user()?.id;
  }

  loadAll(): void {
    this.loading.set(true);
    this.errorMessage.set(null);
    this.teamService.listRoles().subscribe({
      next: (roles) => this.roles.set(roles),
      error: (err) => this.handleError(err, 'Failed to load roles.'),
    });
    this.teamService.listMembers().subscribe({
      next: (members) => {
        this.members.set(members);
        this.loading.set(false);
      },
      error: (err) => {
        this.loading.set(false);
        this.handleError(err, 'Failed to load team members.');
      },
    });
    this.teamService.listInvitations().subscribe({
      next: (invitations) => this.invitations.set(invitations),
      error: (err) => this.handleError(err, 'Failed to load invitations.'),
    });
  }

  submitInvite(): void {
    if (!this.inviteEmail.trim() || !this.inviteRoleId || this.submittingInvite()) return;
    this.submittingInvite.set(true);
    this.errorMessage.set(null);
    this.successMessage.set(null);
    this.teamService
      .inviteMember({
        email: this.inviteEmail.trim(),
        ...(this.inviteName.trim() ? { name: this.inviteName.trim() } : {}),
        roleId: this.inviteRoleId,
      })
      .subscribe({
        next: (inv) => {
          this.submittingInvite.set(false);
          this.inviteEmail = '';
          this.inviteName = '';
          this.successMessage.set(`Invitation created for ${inv.email} (${inv.roleName}).`);
          this.loadAll();
        },
        error: (err) => {
          this.submittingInvite.set(false);
          this.handleError(err, 'Failed to send invitation.');
        },
      });
  }

  changeRole(member: TeamMemberItem, nextRoleId: string): void {
    if (!nextRoleId || nextRoleId === member.roleId) return;
    this.busyMembershipId.set(member.membershipId);
    this.errorMessage.set(null);
    this.successMessage.set(null);
    this.teamService.updateMemberRole(member.membershipId, nextRoleId).subscribe({
      next: (updated) => {
        this.busyMembershipId.set(null);
        this.members.update((prev) =>
          prev.map((m) => (m.membershipId === updated.membershipId ? updated : m)),
        );
        this.successMessage.set(`Updated role for ${updated.name} to ${updated.roleName}.`);
      },
      error: (err) => {
        this.busyMembershipId.set(null);
        this.handleError(err, 'Failed to update member role.');
        this.loadAll();
      },
    });
  }

  deactivate(member: TeamMemberItem): void {
    this.busyMembershipId.set(member.membershipId);
    this.errorMessage.set(null);
    this.successMessage.set(null);
    this.teamService.deactivateMember(member.membershipId).subscribe({
      next: (updated) => {
        this.busyMembershipId.set(null);
        this.members.update((prev) =>
          prev.map((m) => (m.membershipId === updated.membershipId ? updated : m)),
        );
        this.successMessage.set(
          `${updated.name} has been deactivated and their assigned conversations are now unassigned.`,
        );
      },
      error: (err) => {
        this.busyMembershipId.set(null);
        this.handleError(err, 'Failed to deactivate member.');
      },
    });
  }

  resend(inv: TeamInvitationItem): void {
    this.busyInvitationId.set(inv.id);
    this.errorMessage.set(null);
    this.successMessage.set(null);
    this.teamService.resendInvitation(inv.id).subscribe({
      next: (updated) => {
        this.busyInvitationId.set(null);
        this.invitations.update((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
        this.successMessage.set(`Invitation resent to ${updated.email}.`);
      },
      error: (err) => {
        this.busyInvitationId.set(null);
        this.handleError(err, 'Failed to resend invitation.');
      },
    });
  }

  revoke(inv: TeamInvitationItem): void {
    this.busyInvitationId.set(inv.id);
    this.errorMessage.set(null);
    this.successMessage.set(null);
    this.teamService.revokeInvitation(inv.id).subscribe({
      next: (updated) => {
        this.busyInvitationId.set(null);
        this.invitations.update((prev) => prev.map((i) => (i.id === updated.id ? updated : i)));
        this.successMessage.set(`Invitation for ${updated.email} has been revoked.`);
      },
      error: (err) => {
        this.busyInvitationId.set(null);
        this.handleError(err, 'Failed to revoke invitation.');
      },
    });
  }

  private handleError(err: unknown, fallback: string): void {
    if (err instanceof HttpErrorResponse) {
      const msg = err.error?.error?.message;
      if (typeof msg === 'string' && msg.length > 0) {
        this.errorMessage.set(msg);
        return;
      }
    }
    this.errorMessage.set(fallback);
  }
}
