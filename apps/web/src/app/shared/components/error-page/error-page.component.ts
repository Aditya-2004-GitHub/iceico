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
      <p class="text-muted mb-4">Sorry, we could not open this page right now. Please try again.</p>
      <a routerLink="/dashboard" class="btn btn-outline-primary">Go to Dashboard</a>
    </div>
  `,
})
export class ErrorPageComponent {}
