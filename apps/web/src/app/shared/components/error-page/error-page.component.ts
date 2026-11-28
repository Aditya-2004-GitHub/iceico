import { Component } from '@angular/core';
import { RouterLink } from '@angular/router';

@Component({
  selector: 'app-error-page',
  standalone: true,
  imports: [RouterLink],
  template: `
    <div class="container py-5 text-center">
      <div class="text-danger mb-2">
        <i class="fa-solid fa-triangle-exclamation fa-3x"></i>
      </div>
      <h1 class="h4 mb-3">Something Went Wrong</h1>
      <p class="text-muted mb-4">
        An unexpected error occurred in the application. Please try again.
      </p>
      <a routerLink="/dashboard" class="btn btn-outline-primary">Return to Dashboard</a>
    </div>
  `,
})
export class ErrorPageComponent {}
