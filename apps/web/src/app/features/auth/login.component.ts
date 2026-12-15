import { CommonModule } from '@angular/common';
import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Component, inject, signal } from '@angular/core';
import { FormBuilder, FormsModule, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { environment } from '../../../environments/environment';
import { AuthService } from '../../core/services/auth.service';

@Component({
  selector: 'app-login',
  standalone: true,
  imports: [CommonModule, FormsModule, ReactiveFormsModule],
  template: `
    <div class="min-vh-100 d-flex align-items-center justify-content-center bg-light p-3">
      <div class="card shadow-sm border-0 login-card">
        <div class="card-body p-4">
          <div class="text-center mb-4">
            <i class="fa-brands fa-whatsapp text-success fs-1 mb-2"></i>
            <h1 class="h4 fw-bold mb-1">WhatsApp Business Log In</h1>
            <p class="text-muted small mb-0">
              Log in to manage your business workspace or admin panel
            </p>
          </div>

          @if (errorMessage()) {
            <div class="alert alert-danger py-2 small" role="alert">
              <i class="fa-solid fa-circle-exclamation me-1"></i>
              {{ errorMessage() }}
            </div>
          }

          @if (forgotMode()) {
            @if (forgotMessage()) {
              <div class="alert alert-success py-2 small" role="status">
                {{ forgotMessage() }}
              </div>
            }
            <form (ngSubmit)="submitForgotPassword()">
              <div class="mb-3">
                <label for="forgot-email" class="form-label small fw-semibold">
                  Account Email Address
                </label>
                <input
                  id="forgot-email"
                  type="email"
                  class="form-control"
                  name="forgotEmail"
                  [(ngModel)]="forgotEmail"
                  placeholder="owner@business.in"
                  required
                />
              </div>
              <button
                type="submit"
                class="btn btn-success w-100 mb-2"
                [disabled]="submitting() || !forgotEmail.trim()"
              >
                {{ submitting() ? 'Sending...' : 'Send Password Reset Link' }}
              </button>
              <button
                type="button"
                class="btn btn-link btn-sm w-100 text-decoration-none"
                (click)="toggleForgotMode(false)"
              >
                Back to Log In
              </button>
            </form>
          } @else {
            <form [formGroup]="form" (ngSubmit)="submit()">
              <div class="mb-3">
                <label for="login-email" class="form-label small fw-semibold">Email Address</label>
                <input
                  id="login-email"
                  type="email"
                  class="form-control"
                  formControlName="email"
                  placeholder="owner@business.in"
                  autocomplete="email"
                />
              </div>

              <div class="mb-2">
                <label for="login-password" class="form-label small fw-semibold">Password</label>
                <input
                  id="login-password"
                  type="password"
                  class="form-control"
                  formControlName="password"
                  placeholder="Enter password"
                  autocomplete="current-password"
                />
              </div>

              <div class="text-end mb-3">
                <button
                  type="button"
                  class="btn btn-link btn-sm p-0 text-decoration-none"
                  (click)="toggleForgotMode(true)"
                >
                  Forgot Password?
                </button>
              </div>

              <button
                type="submit"
                class="btn btn-success w-100"
                [disabled]="form.invalid || submitting()"
              >
                @if (submitting()) {
                  <span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>
                  Logging in...
                } @else {
                  <i class="fa-solid fa-right-to-bracket me-2"></i>
                  Log In
                }
              </button>
            </form>
          }
        </div>
      </div>
    </div>
  `,
  styles: [
    `
      .login-card {
        width: 100%;
        max-width: 420px;
      }
    `,
  ],
})
export class LoginComponent {
  private readonly fb = inject(FormBuilder);
  private readonly http = inject(HttpClient);
  private readonly authService = inject(AuthService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  readonly submitting = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly forgotMode = signal(false);
  readonly forgotMessage = signal<string | null>(null);
  forgotEmail = '';

  readonly form = this.fb.nonNullable.group({
    email: ['', [Validators.required, Validators.email]],
    password: ['', [Validators.required, Validators.minLength(8)]],
  });

  toggleForgotMode(enabled: boolean): void {
    this.forgotMode.set(enabled);
    this.errorMessage.set(null);
    this.forgotMessage.set(null);
    if (enabled && !this.forgotEmail.trim()) {
      this.forgotEmail = this.form.controls.email.value;
    }
  }

  submitForgotPassword(): void {
    const email = this.forgotEmail.trim();
    if (!email || this.submitting()) return;
    this.submitting.set(true);
    this.errorMessage.set(null);
    this.forgotMessage.set(null);

    this.authService.ensureCsrfToken().subscribe(() => {
      this.http
        .post<{ success: true; data: { message: string } }>(
          `${environment.apiBaseUrl}/auth/forgot-password`,
          { email },
        )
        .subscribe({
          next: (res) => {
            this.submitting.set(false);
            this.forgotMessage.set(
              res.data?.message ??
                'If an account with that email exists, password reset instructions have been sent.',
            );
          },
          error: (err: unknown) => {
            this.submitting.set(false);
            if (err instanceof HttpErrorResponse && err.error?.error?.message) {
              this.errorMessage.set(String(err.error.error.message));
              return;
            }
            this.errorMessage.set('Unable to request password reset. Please try again.');
          },
        });
    });
  }

  submit(): void {
    if (this.form.invalid || this.submitting()) {
      return;
    }
    this.submitting.set(true);
    this.errorMessage.set(null);

    const { email, password } = this.form.getRawValue();
    this.authService.login(email, password).subscribe({
      next: (user) => {
        this.submitting.set(false);
        const redirect = this.route.snapshot.queryParamMap.get('redirect');
        if (
          redirect &&
          redirect.startsWith('/') &&
          !redirect.startsWith('//') &&
          !redirect.startsWith('/login')
        ) {
          void this.router.navigateByUrl(redirect);
          return;
        }
        void this.router.navigateByUrl(user?.isPlatformAdmin ? '/platform-admin' : '/dashboard');
      },
      error: (err: unknown) => {
        this.submitting.set(false);
        if (err instanceof HttpErrorResponse) {
          if (err.status === 0) {
            this.errorMessage.set(
              'Unable to reach the API server (check that dev:api is running and CORS_ALLOWED_ORIGINS includes this origin).',
            );
            return;
          }
          const msg = err.error?.error?.message ?? 'Invalid email or password.';
          this.errorMessage.set(String(msg));
          return;
        }
        this.errorMessage.set('Unable to sign in right now. Please try again.');
      },
    });
  }
}
