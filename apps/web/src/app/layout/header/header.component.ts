import { Component, output } from '@angular/core';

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
        <span><i class="fa-solid fa-layer-group me-1"></i>Phase 1 Foundation</span>
      </div>
    </header>
  `,
})
export class HeaderComponent {
  readonly toggleSidebar = output<void>();
}
