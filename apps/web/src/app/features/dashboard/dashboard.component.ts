import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

@Component({
  selector: 'app-dashboard',
  standalone: true,
  imports: [RouterLink],
  template: `
    <section class="container-fluid px-0">
      <div class="d-flex justify-content-between align-items-center mb-4">
        <div>
          <h1 class="h3 mb-1">Welcome to WhatsApp Business Dashboard</h1>
          <p class="text-muted mb-0">
            Manage customer chats, contacts, message templates, and WhatsApp campaigns from one
            place.
          </p>
        </div>
        <span class="badge text-bg-success">
          <i class="fa-solid fa-check-circle me-1"></i>Ready to Use
        </span>
      </div>

      <div class="row g-3">
        <div class="col-md-3 col-sm-6">
          <a routerLink="/inbox" class="card shadow-sm h-100 text-decoration-none text-dark">
            <div class="card-body">
              <h2 class="h6 text-success"><i class="fa-solid fa-inbox me-2"></i>Shared Inbox</h2>
              <p class="mb-0 small text-muted">
                Read and reply to customer WhatsApp messages with your team.
              </p>
            </div>
          </a>
        </div>
        <div class="col-md-3 col-sm-6">
          <a routerLink="/contacts" class="card shadow-sm h-100 text-decoration-none text-dark">
            <div class="card-body">
              <h2 class="h6 text-primary">
                <i class="fa-solid fa-address-book me-2"></i>Contacts & Groups
              </h2>
              <p class="mb-0 small text-muted">
                Add customers, import lists, and manage message permissions.
              </p>
            </div>
          </a>
        </div>
        <div class="col-md-3 col-sm-6">
          <a routerLink="/campaigns" class="card shadow-sm h-100 text-decoration-none text-dark">
            <div class="card-body">
              <h2 class="h6 text-warning"><i class="fa-solid fa-bullhorn me-2"></i>Campaigns</h2>
              <p class="mb-0 small text-muted">
                Send bulk WhatsApp updates and track delivery reports.
              </p>
            </div>
          </a>
        </div>
        <div class="col-md-3 col-sm-6">
          <a routerLink="/meta-setup" class="card shadow-sm h-100 text-decoration-none text-dark">
            <div class="card-body">
              <h2 class="h6 text-success">
                <i class="fa-brands fa-whatsapp me-2"></i>WhatsApp Setup
              </h2>
              <p class="mb-0 small text-muted">
                Connect your WhatsApp Business Account to start sending messages.
              </p>
            </div>
          </a>
        </div>
      </div>
    </section>
  `,
})
export class DashboardComponent {}
