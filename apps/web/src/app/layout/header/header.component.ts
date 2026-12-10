import { Component, computed, inject, output } from '@angular/core';
import { Router } from '@angular/router';
import { AuthService } from '../../core/services/auth.service';

@Component({
  selector: 'app-header',
  standalone: true,
  template: `
    <header class="navbar navbar-expand-lg bg-white border-bottom px-3 py-2">
      <div class="d-flex align-items-center gap-2">
        <button
          type="button"
          class="btn btn-outline-secondary btn-sm d-lg-none"
          aria-label="Toggle navigation"
          (click)="toggleSidebar.emit()"
        >
          <i class="fa-solid fa-bars"></i>
        </button>
        <span class="navbar-brand mb-0 h6 fw-semibold">
          <i class="fa-brands fa-whatsapp text-success me-2"></i>
          WhatsApp SaaS Platform
        </span>
      </div>
      <div class="ms-auto d-flex align-items-center gap-3 text-muted small">
        @if (activeTenantName()) {
          <span class="badge bg-light text-dark border">
            <i class="fa-solid fa-building me-1"></i>{{ activeTenantName() }}
          </span>
        }
        @if (user(); as currentUser) {
          <span class="d-none d-sm-inline">
            <i class="fa-solid fa-user-check text-success me-1"></i>{{ currentUser.email }}
          </span>
          <button type="button" class="btn btn-outline-secondary btn-sm" (click)="signOut()">
            <i class="fa-solid fa-right-from-bracket me-1"></i>Sign Out
          </button>
        }
      </div>
    </header>
  `,
  styles: [
    `
      :host {
        position: sticky;
        top: 0;
        z-index: 1020;
        display: block;
      }
    `,
  ],
})
export class HeaderComponent {
  private readonly authService = inject(AuthService);
  private readonly router = inject(Router);

  readonly toggleSidebar = output<void>();
  readonly user = this.authService.user;
  readonly activeTenantName = computed(() => {
    const current = this.user();
    if (!current?.activeTenantId || !current.memberships?.length) {
      return null;
    }
    return (
      current.memberships.find((m) => m.tenantId === current.activeTenantId)?.tenantName ?? null
    );
  });

  signOut(): void {
    this.authService.logout().subscribe(() => {
      void this.router.navigate(['/login']);
    });
  }
}
