import { Component, signal } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { HeaderComponent } from '../header/header.component';
import { SidebarComponent } from '../sidebar/sidebar.component';

@Component({
  selector: 'app-main-layout',
  standalone: true,
  imports: [RouterOutlet, HeaderComponent, SidebarComponent],
  template: `
    <div class="d-flex flex-column min-vh-100 bg-light">
      <app-header (toggleSidebar)="toggleMobileSidebar()" />
      <div class="d-flex flex-grow-1">
        <app-sidebar [mobileOpen]="mobileSidebarOpen()" />
        <main class="flex-grow-1 p-4" style="min-width: 0">
          <router-outlet />
        </main>
      </div>
    </div>
  `,
})
export class MainLayoutComponent {
  protected readonly mobileSidebarOpen = signal(false);

  protected toggleMobileSidebar(): void {
    this.mobileSidebarOpen.update((open) => !open);
  }
}
