import { Component } from '@angular/core';

@Component({
  selector: 'app-dashboard',
  standalone: true,
  template: `
    <section class="container-fluid px-0">
      <div class="d-flex justify-content-between align-items-center mb-4">
        <div>
          <h1 class="h3 mb-1">Dashboard</h1>
          <p class="text-muted mb-0">
            Engineering foundation placeholder. Business modules will be added in upcoming phases.
          </p>
        </div>
        <span class="badge text-bg-success">
          <i class="fa-solid fa-check-circle me-1"></i>Shell Ready
        </span>
      </div>

      <div class="row g-3">
        <div class="col-md-4">
          <div class="card shadow-sm h-100">
            <div class="card-body">
              <h2 class="h6 text-muted">
                <i class="fa-solid fa-building me-2 text-primary"></i>Multi-Tenant Core
              </h2>
              <p class="mb-0 small">Planned for Phases 2–3 (PostgreSQL + Prisma + RBAC).</p>
            </div>
          </div>
        </div>
        <div class="col-md-4">
          <div class="card shadow-sm h-100">
            <div class="card-body">
              <h2 class="h6 text-muted">
                <i class="fa-brands fa-whatsapp me-2 text-success"></i>Meta Cloud API
              </h2>
              <p class="mb-0 small">
                Planned for Phases 5–8 (Embedded Signup, Webhooks, Messaging).
              </p>
            </div>
          </div>
        </div>
        <div class="col-md-4">
          <div class="card shadow-sm h-100">
            <div class="card-body">
              <h2 class="h6 text-muted">
                <i class="fa-solid fa-comments me-2 text-info"></i>Shared Inbox & Campaigns
              </h2>
              <p class="mb-0 small">Planned for Phases 9–10 (Real-time Socket.IO & BullMQ).</p>
            </div>
          </div>
        </div>
      </div>
    </section>
  `,
})
export class DashboardComponent {}
