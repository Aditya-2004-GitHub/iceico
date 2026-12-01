import { CommonModule } from '@angular/common';
import { Component, effect, inject, input, output } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';

@Component({
  selector: 'app-reason-confirm-modal',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule],
  template: `
    @if (open()) {
      <div
        class="modal d-block modal-backdrop-custom"
        tabindex="-1"
        role="dialog"
        aria-modal="true"
      >
        <div class="modal-dialog modal-dialog-centered">
          <div class="modal-content shadow">
            <div class="modal-header">
              <h5 class="modal-title fw-semibold">{{ title() }}</h5>
              <button
                type="button"
                class="btn-close"
                aria-label="Close"
                [disabled]="busy()"
                (click)="cancelled.emit()"
              ></button>
            </div>
            <form [formGroup]="form" (ngSubmit)="submit()">
              <div class="modal-body">
                <p class="text-muted small mb-3">{{ description() }}</p>

                @if (errorMessage()) {
                  <div class="alert alert-danger py-2 small" role="alert">
                    {{ errorMessage() }}
                  </div>
                }

                <div class="mb-2">
                  <label for="audit-reason-input" class="form-label small fw-semibold">
                    Audit Reason <span class="text-danger">*</span>
                  </label>
                  <textarea
                    id="audit-reason-input"
                    rows="3"
                    class="form-control"
                    formControlName="reason"
                    placeholder="Provide a clear reason (minimum 5 characters)..."
                  ></textarea>
                  @if (form.controls.reason.touched && form.controls.reason.invalid) {
                    <div class="text-danger small mt-1">
                      Reason is required (5 to 500 characters).
                    </div>
                  }
                </div>
              </div>
              <div class="modal-footer">
                <button
                  type="button"
                  class="btn btn-outline-secondary btn-sm"
                  [disabled]="busy()"
                  (click)="cancelled.emit()"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  class="btn btn-sm"
                  [class.btn-danger]="destructive()"
                  [class.btn-success]="!destructive()"
                  [disabled]="form.invalid || busy()"
                >
                  @if (busy()) {
                    <span class="spinner-border spinner-border-sm me-1" aria-hidden="true"></span>
                  }
                  {{ confirmLabel() }}
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    }
  `,
  styles: [
    `
      .modal-backdrop-custom {
        background-color: rgba(0, 0, 0, 0.45);
        z-index: 1055;
      }
    `,
  ],
})
export class ReasonConfirmModalComponent {
  private readonly fb = inject(FormBuilder);

  readonly open = input<boolean>(false);
  readonly title = input<string>('Confirm Action');
  readonly description = input<string>('');
  readonly confirmLabel = input<string>('Confirm');
  readonly destructive = input<boolean>(false);
  readonly busy = input<boolean>(false);
  readonly errorMessage = input<string | null>(null);

  readonly confirmed = output<string>();
  readonly cancelled = output<void>();

  readonly form = this.fb.nonNullable.group({
    reason: ['', [Validators.required, Validators.minLength(5), Validators.maxLength(500)]],
  });

  constructor() {
    effect(() => {
      if (this.open()) {
        this.form.reset({ reason: '' });
      }
    });
  }

  submit(): void {
    if (this.form.invalid || this.busy()) {
      this.form.markAllAsTouched();
      return;
    }
    this.confirmed.emit(this.form.controls.reason.value.trim());
  }
}
