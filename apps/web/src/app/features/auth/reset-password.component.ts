import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { environment } from '../../../environments/environment';
import { AuthService } from '../../core/services/auth.service';

@Component({
  selector: 'app-reset-password',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="container py-5" style="max-width: 460px">
      <div class="card shadow-sm">
        <div class="card-body p-4">
          <h1 class="h4 fw-bold mb-2">
            <i class="fa-brands fa-whatsapp text-success me-2"></i>Set Your Password
          </h1>
          <p class="small text-muted mb-3">
            Create a strong password for your ICEICO WhatsApp SaaS account.
          </p>

          @if (!token()) {
            <div class="alert alert-danger small">
              Missing password setup token. Please use the link sent to your email.
            </div>
            <a routerLink="/login" class="btn btn-outline-secondary btn-sm">Go to Sign In</a>
          } @else if (completed()) {
            <div class="alert alert-success small">
              Your password has been set successfully. You can now sign in.
            </div>
            <a routerLink="/login" class="btn btn-success btn-sm w-100">Sign In</a>
          } @else {
            @if (errorMessage()) {
              <div class="alert alert-danger small py-2">{{ errorMessage() }}</div>
            }
            <form (ngSubmit)="submit()">
              <div class="mb-3">
                <label for="newPassword" class="form-label small fw-semibold">New Password</label>
                <input
                  id="newPassword"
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
              <div class="mb-3">
                <label for="confirmPassword" class="form-label small fw-semibold"
                  >Confirm Password</label
                >
                <input
                  id="confirmPassword"
                  type="password"
                  class="form-control form-control-sm"
                  name="confirmPassword"
                  [(ngModel)]="confirmPassword"
                  required
                />
              </div>
              <button type="submit" class="btn btn-success btn-sm w-100" [disabled]="submitting()">
                {{ submitting() ? 'Saving...' : 'Save Password' }}
              </button>
            </form>
          }
        </div>
      </div>
    </div>
  `,
})
export class ResetPasswordComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly http = inject(HttpClient);
  private readonly authService = inject(AuthService);

  readonly token = signal('');
  readonly submitting = signal(false);
  readonly completed = signal(false);
  readonly errorMessage = signal<string | null>(null);

  password = '';
  confirmPassword = '';

  ngOnInit(): void {
    this.token.set(this.route.snapshot.queryParamMap.get('token') ?? '');
  }

  submit(): void {
    if (this.submitting() || !this.token()) return;
    if (this.password !== this.confirmPassword) {
      this.errorMessage.set('Passwords do not match.');
      return;
    }
    this.submitting.set(true);
    this.errorMessage.set(null);

    this.authService.ensureCsrfToken().subscribe(() => {
      this.http
        .post(`${environment.apiBaseUrl}/auth/reset-password`, {
          token: this.token(),
          password: this.password,
        })
        .subscribe({
          next: () => {
            this.submitting.set(false);
            this.completed.set(true);
          },
          error: (err) => {
            this.submitting.set(false);
            if (err instanceof HttpErrorResponse) {
              const msg = err.error?.error?.message;
              if (typeof msg === 'string' && msg.length > 0) {
                this.errorMessage.set(msg);
                return;
              }
            }
            this.errorMessage.set('Failed to set password. The link may have expired.');
          },
        });
    });
  }
}
