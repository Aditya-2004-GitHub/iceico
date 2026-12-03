import { Component, inject, OnInit, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import type { MessageDto, MessageEventDto } from '@whatsapp-saas/shared-types';
import { MessagesApiService } from './messages.service';

@Component({
  selector: 'app-message-detail',
  standalone: true,
  imports: [RouterLink],
  template: `
    <div class="d-flex justify-content-between align-items-center mb-4">
      <div>
        <h1 class="h3 mb-1">Message Details</h1>
        <p class="text-muted mb-0">Delivery status lifecycle and append-only provider events.</p>
      </div>
      <a routerLink="/messages" class="btn btn-outline-secondary btn-sm">Back to Messages</a>
    </div>

    @if (error()) {
      <div class="alert alert-danger" role="alert">{{ error() }}</div>
    }

    @if (loading()) {
      <div class="card border-0 shadow-sm">
        <div class="card-body text-center py-5 text-muted">Loading message...</div>
      </div>
    } @else if (message()) {
      <div class="row g-4">
        <div class="col-12 col-lg-5">
          <div class="card border-0 shadow-sm">
            <div class="card-header bg-white fw-semibold">Summary</div>
            <div class="card-body">
              <dl class="row mb-0 small">
                <dt class="col-sm-4 text-muted">Status</dt>
                <dd class="col-sm-8">
                  <span
                    class="badge"
                    [class.bg-secondary]="
                      message()!.status === 'QUEUED' || message()!.status === 'PROCESSING'
                    "
                    [class.bg-info]="message()!.status === 'SENT'"
                    [class.bg-primary]="message()!.status === 'DELIVERED'"
                    [class.bg-success]="message()!.status === 'READ'"
                    [class.bg-danger]="message()!.status === 'FAILED'"
                    [class.bg-warning]="
                      message()!.status === 'CANCELLED' || message()!.status === 'UNKNOWN'
                    "
                    [class.text-dark]="
                      message()!.status === 'CANCELLED' || message()!.status === 'UNKNOWN'
                    "
                  >
                    {{ message()!.status }}
                  </span>
                </dd>
                <dt class="col-sm-4 text-muted">Direction</dt>
                <dd class="col-sm-8">{{ message()!.direction }}</dd>
                <dt class="col-sm-4 text-muted">Type</dt>
                <dd class="col-sm-8">{{ message()!.type }}</dd>
                <dt class="col-sm-4 text-muted">Purpose</dt>
                <dd class="col-sm-8">{{ message()!.purpose }}</dd>
                <dt class="col-sm-4 text-muted">Provider ID</dt>
                <dd class="col-sm-8">
                  <code>{{ message()!.metaMessageId || 'Pending' }}</code>
                </dd>
                <dt class="col-sm-4 text-muted">Sent At</dt>
                <dd class="col-sm-8">{{ message()!.sentAt || '—' }}</dd>
                <dt class="col-sm-4 text-muted">Delivered At</dt>
                <dd class="col-sm-8">{{ message()!.deliveredAt || '—' }}</dd>
                <dt class="col-sm-4 text-muted">Read At</dt>
                <dd class="col-sm-8">{{ message()!.readAt || '—' }}</dd>
                @if (message()!.failureMessage) {
                  <dt class="col-sm-4 text-danger">Failure</dt>
                  <dd class="col-sm-8 text-danger">{{ message()!.failureMessage }}</dd>
                }
              </dl>
            </div>
          </div>
        </div>

        <div class="col-12 col-lg-7">
          <div class="card border-0 shadow-sm">
            <div class="card-header bg-white fw-semibold">Status Event History</div>
            <div class="table-responsive">
              <table class="table table-sm align-middle mb-0">
                <thead class="table-light">
                  <tr>
                    <th>Transition</th>
                    <th>Source</th>
                    <th>Occurred At</th>
                  </tr>
                </thead>
                <tbody>
                  @if (events().length === 0) {
                    <tr>
                      <td colspan="3" class="text-center text-muted py-4">No events recorded.</td>
                    </tr>
                  } @else {
                    @for (ev of events(); track ev.id) {
                      <tr>
                        <td>
                          <span class="text-muted">{{ ev.previousStatus || 'NONE' }}</span>
                          &rarr;
                          <strong>{{ ev.eventType }}</strong>
                        </td>
                        <td>{{ ev.source }}</td>
                        <td class="small text-muted">{{ ev.occurredAt }}</td>
                      </tr>
                    }
                  }
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    }
  `,
})
export class MessageDetailComponent implements OnInit {
  private readonly messagesApi = inject(MessagesApiService);
  private readonly route = inject(ActivatedRoute);

  readonly message = signal<MessageDto | null>(null);
  readonly events = signal<MessageEventDto[]>([]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);

  ngOnInit(): void {
    const id = this.route.snapshot.paramMap.get('messageId');
    if (id) {
      this.loading.set(true);
      this.messagesApi.getDetails(id).subscribe({
        next: (res) => {
          this.message.set(res.message);
          this.events.set(res.events);
          this.loading.set(false);
        },
        error: (err) => {
          this.error.set(err?.error?.error?.message ?? 'Failed to load message');
          this.loading.set(false);
        },
      });
    }
  }
}
