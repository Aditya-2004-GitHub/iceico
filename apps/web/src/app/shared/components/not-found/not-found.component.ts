import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

@Component({
  selector: 'app-not-found',
  standalone: true,
  imports: [RouterLink],
  template: `
    <div class="container py-5 text-center">
      <div class="display-4 text-muted mb-2">404</div>
      <h1 class="h4 mb-3">Page Not Found</h1>
      <p class="text-muted mb-4">The requested route does not exist.</p>
      <a routerLink="/dashboard" class="btn btn-primary">
        <i class="fa-solid fa-arrow-left me-2"></i>Back to Dashboard
      </a>
    </div>
  `,
})
export class NotFoundComponent {}
