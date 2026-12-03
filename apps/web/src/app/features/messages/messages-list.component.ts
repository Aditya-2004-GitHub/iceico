import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import type { MessageDto } from '@whatsapp-saas/shared-types';
import { MessagesApiService } from './messages.service';

@Component({
  selector: 'app-messages-list',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-4">
      <div>
        <h1 class="h3 mb-1">Messages</h1>
        <p class="text-muted mb-0">
          Track outbound and inbound WhatsApp messages and delivery statuses.
        </p>
      </div>
      <a routerLink="/messages/compose" class="btn btn-success">
        <i class="fa-solid fa-paper-plane me-1"></i>
        Compose Message
      </a>
    </div>

    <div class="card border-0 shadow-sm mb-3">
      <div class="card-body">
        <div class="row g-2 align-items-end">
          <div class="col-6 col-md-3">
            <label class="form-label small text-muted mb-1">Direction</label>
            <select class="form-select" [(ngModel)]="directionFilter" (change)="reload()">
              <option value="">All</option>
              <option value="OUTBOUND">OUTBOUND</option>
              <option value="INBOUND">INBOUND</option>
            </select>
          </div>
          <div class="col-6 col-md-3">
            <label class="form-label small text-muted mb-1">Status</label>
            <select class="form-select" [(ngModel)]="statusFilter" (change)="reload()">
              <option value="">All</option>
              <option value="QUEUED">QUEUED</option>
              <option value="PROCESSING">PROCESSING</option>
              <option value="SENT">SENT</option>
              <option value="DELIVERED">DELIVERED</option>
              <option value="READ">READ</option>
              <option value="FAILED">FAILED</option>
              <option value="CANCELLED">CANCELLED</option>
              <option value="UNKNOWN">UNKNOWN (Ambiguous)</option>
            </select>
          </div>
          <div class="col-6 col-md-3">
            <label class="form-label small text-muted mb-1">Type</label>
            <select class="form-select" [(ngModel)]="typeFilter" (change)="reload()">
              <option value="">All</option>
              <option value="TEXT">TEXT</option>
              <option value="TEMPLATE">TEMPLATE</option>
            </select>
          </div>
          <div class="col-6 col-md-3">
            <button type="button" class="btn btn-dark w-100" (click)="reload()">Refresh</button>
          </div>
        </div>
      </div>
    </div>

    @if (error()) {
      <div class="alert alert-danger" role="alert">{{ error() }}</div>
    }

    @if (loading()) {
      <div class="card border-0 shadow-sm">
        <div class="card-body text-center py-5 text-muted">
          <div class="spinner-border spinner-border-sm me-2" role="status"></div>
          Loading messages...
        </div>
      </div>
    } @else if (messages().length === 0) {
      <div class="card border-0 shadow-sm">
        <div class="card-body text-center py-5">
          <i class="fa-solid fa-comments fa-2x text-muted mb-2"></i>
          <h2 class="h5">No messages yet</h2>
          <p class="text-muted mb-3">Send a text or approved template message to get started.</p>
          <a routerLink="/messages/compose" class="btn btn-success btn-sm">Compose Message</a>
        </div>
      </div>
    } @else {
      <div class="card border-0 shadow-sm">
        <div class="table-responsive">
          <table class="table table-hover align-middle mb-0">
            <thead class="table-light">
              <tr>
                <th>Recipient / Contact</th>
                <th>Direction</th>
                <th>Type &amp; Preview</th>
                <th>Status</th>
                <th>Created</th>
                <th class="text-end">Details</th>
              </tr>
            </thead>
            <tbody>
              @for (msg of messages(); track msg.id) {
                <tr>
                  <td>
                    <div class="fw-semibold">{{ msg.contactName || 'Unknown Contact' }}</div>
                    <div class="small text-muted">
                      <code>{{ msg.contactPhoneE164 || '—' }}</code>
                    </div>
                  </td>
                  <td>
                    <span
                      class="badge"
                      [class.bg-primary-subtle]="msg.direction === 'OUTBOUND'"
                      [class.text-primary]="msg.direction === 'OUTBOUND'"
                      [class.bg-info-subtle]="msg.direction === 'INBOUND'"
                      [class.text-info]="msg.direction === 'INBOUND'"
                    >
                      {{ msg.direction }}
                    </span>
                  </td>
                  <td>
                    <span class="badge bg-light text-dark border me-1">{{ msg.type }}</span>
                    @if (msg.type === 'TEMPLATE') {
                      <span class="small">{{ msg.templateName }} ({{ msg.templateLanguage }})</span>
                    } @else {
                      <span class="small text-muted">
                        {{ previewText(msg) }}
                      </span>
                    }
                  </td>
                  <td>
                    <span
                      class="badge"
                      [class.bg-secondary]="msg.status === 'QUEUED' || msg.status === 'PROCESSING'"
                      [class.bg-info]="msg.status === 'SENT'"
                      [class.bg-primary]="msg.status === 'DELIVERED'"
                      [class.bg-success]="msg.status === 'READ'"
                      [class.bg-danger]="msg.status === 'FAILED'"
                      [class.bg-warning]="msg.status === 'CANCELLED' || msg.status === 'UNKNOWN'"
                      [class.text-dark]="msg.status === 'CANCELLED' || msg.status === 'UNKNOWN'"
                    >
                      {{ msg.status }}
                    </span>
                    @if (msg.failureCode) {
                      <div class="small text-danger">{{ msg.failureCode }}</div>
                    }
                  </td>
                  <td class="small text-muted">{{ msg.createdAt }}</td>
                  <td class="text-end">
                    <a
                      [routerLink]="['/messages', msg.id]"
                      class="btn btn-outline-secondary btn-sm"
                    >
                      Inspect
                    </a>
                  </td>
                </tr>
              }
            </tbody>
          </table>
        </div>
        @if (hasMore()) {
          <div class="card-footer bg-white text-center">
            <button
              type="button"
              class="btn btn-outline-primary btn-sm"
              [disabled]="loadingMore()"
              (click)="loadMore()"
            >
              {{ loadingMore() ? 'Loading...' : 'Load More' }}
            </button>
          </div>
        }
      </div>
    }
  `,
})
export class MessagesListComponent implements OnInit {
  private readonly messagesApi = inject(MessagesApiService);

  readonly messages = signal<MessageDto[]>([]);
  readonly loading = signal(false);
  readonly loadingMore = signal(false);
  readonly error = signal<string | null>(null);
  readonly nextCursor = signal<string | null>(null);
  readonly hasMore = signal(false);

  directionFilter = '';
  statusFilter = '';
  typeFilter = '';

  ngOnInit(): void {
    this.reload();
  }

  previewText(msg: MessageDto): string {
    const body = msg.payload?.['body'];
    if (typeof body === 'string') {
      return body.length > 50 ? `${body.slice(0, 50)}...` : body;
    }
    const textObj = msg.payload?.['text'] as Record<string, unknown> | undefined;
    if (typeof textObj?.['body'] === 'string') {
      const txt = textObj['body'];
      return txt.length > 50 ? `${txt.slice(0, 50)}...` : txt;
    }
    return '—';
  }

  reload(): void {
    this.loading.set(true);
    this.error.set(null);
    this.messagesApi
      .list({
        limit: 20,
        direction: this.directionFilter || undefined,
        status: this.statusFilter || undefined,
        type: this.typeFilter || undefined,
      })
      .subscribe({
        next: (res) => {
          this.messages.set(res.items);
          this.nextCursor.set(res.nextCursor);
          this.hasMore.set(res.hasMore);
          this.loading.set(false);
        },
        error: (err) => {
          this.error.set(err?.error?.error?.message ?? 'Failed to load messages');
          this.loading.set(false);
        },
      });
  }

  loadMore(): void {
    const cursor = this.nextCursor();
    if (!cursor) return;
    this.loadingMore.set(true);
    this.messagesApi
      .list({
        cursor,
        limit: 20,
        direction: this.directionFilter || undefined,
        status: this.statusFilter || undefined,
        type: this.typeFilter || undefined,
      })
      .subscribe({
        next: (res) => {
          this.messages.update((prev) => [...prev, ...res.items]);
          this.nextCursor.set(res.nextCursor);
          this.hasMore.set(res.hasMore);
          this.loadingMore.set(false);
        },
        error: (err) => {
          this.error.set(err?.error?.error?.message ?? 'Failed to load more messages');
          this.loadingMore.set(false);
        },
      });
  }
}
