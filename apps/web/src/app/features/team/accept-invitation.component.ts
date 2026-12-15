import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { AuthService } from '../../core/services/auth.service';
import { type InspectedInvitation, TeamService } from './team.service';

@Component({
  selector: 'app-accept-invitation',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="container py-5" style="max-width: 480px">
      <div class="card shadow-sm">
        <div class="card-body p-4">
          <h1 class="h4 fw-bold mb-2">
            <i class="fa-brands fa-whatsapp text-success me-2"></i>Join Business Workspace
          </h1>

          @if (loading()) {
            <div class="text-muted small py-3">Validating invitation...</div>
          } @else if (errorMessage() && !invitation()) {
            <div class="alert alert-danger small">{{ errorMessage() }}</div>
            <a routerLink="/login" class="btn btn-outline-secondary btn-sm">Go to Sign In</a>
          } @else if (invitation(); as inv) {
            <div class="bg-light border rounded p-3 mb-3 small">
              <div><strong>Workspace:</strong> {{ inv.tenantName }}</div>
              <div><strong>Email:</strong> {{ inv.email }}</div>
              <div><strong>Role:</strong> {{ inv.roleName }}</div>
            </div>

            @if (inv.status !== 'PENDING') {
              <div class="alert alert-warning small">
                This invitation is <strong>{{ inv.status }}</strong> and can no longer be accepted.
              </div>
              <a routerLink="/login" class="btn btn-outline-secondary btn-sm">Go to Sign In</a>
            } @else if (completed()) {
              <div class="alert alert-success small">
                Invitation accepted! You can now access {{ inv.tenantName }}.
              </div>
              <button type="button" class="btn btn-success btn-sm" (click)="continueToApp()">
                Continue to Workspace
              </button>
            } @else {
              @if (errorMessage()) {
                <div class="alert alert-danger small py-2">{{ errorMessage() }}</div>
              }
              <form (ngSubmit)="submitAccept()">
                @if (inv.requiresAccountCreation) {
                  <div class="mb-3">
                    <label for="acceptName" class="form-label small fw-semibold">Full Name</label>
                    <input
                      id="acceptName"
                      type="text"
                      class="form-control form-control-sm"
                      name="name"
                      [(ngModel)]="name"
                      required
                    />
                  </div>
                  <div class="mb-3">
                    <label for="acceptPassword" class="form-label small fw-semibold"
                      >Create Password</label
                    >
                    <input
                      id="acceptPassword"
                      type="password"
                      class="form-control form-control-sm"
                      name="password"
                      [(ngModel)]="password"
                      required
                    />
                    <div class="form-text">
                      At least 8 characters with uppercase, lowercase, and a number.
                    </div>
                  </div>
                } @else if (!isSignedInAsInvitee()) {
                  <div class="mb-3">
                    <label for="existingPassword" class="form-label small fw-semibold"
                      >Confirm Your Account Password</label
                    >
                    <input
                      id="existingPassword"
                      type="password"
                      class="form-control form-control-sm"
                      name="password"
                      [(ngModel)]="password"
                      required
                    />
                  </div>
                } @else {
                  <p class="small text-muted">
                    You are signed in as <strong>{{ inv.email }}</strong>. Click below to join this
                    workspace.
                  </p>
                }

                <button
                  type="submit"
                  class="btn btn-success w-100 btn-sm"
                  [disabled]="submitting()"
                >
                  {{ submitting() ? 'Accepting...' : 'Accept Invitation' }}
                </button>
              </form>
            }
          }
        </div>
      </div>
    </div>
  `,
})
export class AcceptInvitationComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly teamService = inject(TeamService);
  private readonly authService = inject(AuthService);

  readonly loading = signal(true);
  readonly submitting = signal(false);
  readonly completed = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly invitation = signal<InspectedInvitation | null>(null);

  private token = '';
  name = '';
  password = '';

  ngOnInit(): void {
    this.token = this.route.snapshot.queryParamMap.get('token') ?? '';
    if (!this.token) {
      this.loading.set(false);
      this.errorMessage.set('Missing invitation token.');
      return;
    }

    this.teamService.inspectInvitation(this.token).subscribe({
      next: (inv) => {
        this.invitation.set(inv);
        this.name = inv.name ?? '';
        this.loading.set(false);
      },
      error: (err) => {
        this.loading.set(false);
        this.handleError(err, 'Invitation could not be verified.');
      },
    });
  }

  isSignedInAsInvitee(): boolean {
    const email = this.authService.user()?.email;
    const invEmail = this.invitation()?.email;
    return Boolean(email && invEmail && email.toLowerCase() === invEmail.toLowerCase());
  }

  submitAccept(): void {
    if (this.submitting() || !this.token) return;
    this.submitting.set(true);
    this.errorMessage.set(null);

    this.authService.ensureCsrfToken().subscribe(() => {
      this.teamService
        .acceptInvitation({
          token: this.token,
          ...(this.name.trim() ? { name: this.name.trim() } : {}),
          ...(this.password ? { password: this.password } : {}),
        })
        .subscribe({
          next: () => {
            this.submitting.set(false);
            this.completed.set(true);
          },
          error: (err) => {
            this.submitting.set(false);
            this.handleError(err, 'Failed to accept invitation.');
          },
        });
    });
  }

  continueToApp(): void {
    if (this.authService.user()) {
      void this.router.navigateByUrl('/inbox');
    } else {
      void this.router.navigateByUrl('/login');
    }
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
