import { Component, input } from '@angular/core';
import { RouterLink, RouterLinkActive } from '@angular/router';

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
      </ul>
    </aside>
  `,
  styles: [
    `
      .app-sidebar {
        width: 240px;
        min-height: calc(100vh - 53px);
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
        }
      }
    `,
  ],
})
export class SidebarComponent {
  readonly mobileOpen = input<boolean>(false);
}
