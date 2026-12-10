import { Component, inject, input } from '@angular/core';
import { RouterLink, RouterLinkActive } from '@angular/router';
import { AuthService } from '../../core/services/auth.service';

@Component({
  selector: 'app-sidebar',
  standalone: true,
  imports: [RouterLink, RouterLinkActive],
  template: `
    <aside class="app-sidebar bg-dark text-white p-3" [class.show-mobile]="mobileOpen()">
      <div class="small text-uppercase text-secondary fw-semibold mb-3">Navigation</div>
      <ul class="nav nav-pills flex-column gap-1">
        <li class="nav-item">
          <a
            class="nav-link text-white"
            routerLink="/dashboard"
            routerLinkActive="active bg-success"
          >
            <i class="fa-solid fa-gauge-high me-2"></i>
            Dashboard
          </a>
        </li>
        <li class="nav-item">
          <a class="nav-link text-white" routerLink="/inbox" routerLinkActive="active bg-success">
            <i class="fa-solid fa-inbox me-2"></i>
            Shared Inbox
          </a>
        </li>
        <li class="nav-item">
          <a
            class="nav-link text-white"
            routerLink="/contacts"
            routerLinkActive="active bg-success"
          >
            <i class="fa-solid fa-address-book me-2"></i>
            Contacts
          </a>
        </li>
        <li class="nav-item">
          <a class="nav-link text-white" routerLink="/groups" routerLinkActive="active bg-success">
            <i class="fa-solid fa-layer-group me-2"></i>
            Groups
          </a>
        </li>
        <li class="nav-item">
          <a
            class="nav-link text-white"
            routerLink="/messages"
            routerLinkActive="active bg-success"
          >
            <i class="fa-solid fa-paper-plane me-2"></i>
            Messages
          </a>
        </li>
        <li class="nav-item">
          <a
            class="nav-link text-white"
            routerLink="/campaigns"
            routerLinkActive="active bg-success"
          >
            <i class="fa-solid fa-bullhorn me-2"></i>
            Campaigns
          </a>
        </li>
        <li class="nav-item">
          <a
            class="nav-link text-white"
            routerLink="/templates"
            routerLinkActive="active bg-success"
          >
            <i class="fa-solid fa-file-lines me-2"></i>
            Templates
          </a>
        </li>
        <li class="nav-item">
          <a
            class="nav-link text-white"
            routerLink="/meta-setup"
            routerLinkActive="active bg-success"
          >
            <i class="fa-brands fa-whatsapp me-2"></i>
            WhatsApp Setup
          </a>
        </li>
      </ul>

      @if (authService.user()?.isPlatformAdmin) {
        <div class="small text-uppercase text-secondary fw-semibold mt-4 mb-2">Platform Admin</div>
        <ul class="nav nav-pills flex-column gap-1">
          <li class="nav-item">
            <a
              class="nav-link text-white"
              routerLink="/platform-admin"
              routerLinkActive="active bg-success"
              [routerLinkActiveOptions]="{ exact: true }"
            >
              <i class="fa-solid fa-shield-halved me-2"></i>
              Summary
            </a>
          </li>
          <li class="nav-item">
            <a
              class="nav-link text-white"
              routerLink="/platform-admin/tenants"
              routerLinkActive="active bg-success"
            >
              <i class="fa-solid fa-building me-2"></i>
              Manage Businesses
            </a>
          </li>
        </ul>
      }
    </aside>
  `,
  styles: [
    `
      .app-sidebar {
        width: 240px;
        min-height: calc(100vh - 53px);
      }
      @media (min-width: 992px) {
        .app-sidebar {
          position: sticky;
          top: 53px;
          height: calc(100vh - 53px);
          overflow-y: auto;
        }
      }
      @media (max-width: 991.98px) {
        .app-sidebar {
          display: none;
        }
        .app-sidebar.show-mobile {
          display: block;
          position: fixed;
          z-index: 1030;
          top: 53px;
          left: 0;
          bottom: 0;
          overflow-y: auto;
        }
      }
    `,
  ],
})
export class SidebarComponent {
  readonly authService = inject(AuthService);
  readonly mobileOpen = input<boolean>(false);
}
