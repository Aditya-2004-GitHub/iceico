import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import {
  Component,
  computed,
  type ElementRef,
  HostListener,
  inject,
  OnDestroy,
  OnInit,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { Subscription } from 'rxjs';
import type {
  ConversationDto,
  ConversationStatusDto,
  InboxMemberDto,
  MessageDto,
  MessageTemplateDto,
  RealtimeEventEnvelope,
} from '@whatsapp-saas/shared-types';
import { AuthService } from '../../core/services/auth.service';
import {
  buildTemplateSendComponents,
  extractTemplateParameterSlots,
} from '../../shared/utils/template-params.util';
import { InboxRealtimeService } from './inbox-realtime.service';
import { InboxService } from './inbox.service';

const MESSAGE_STATUS_RANK: Record<string, number> = {
  QUEUED: 0,
  PROCESSING: 1,
  UNKNOWN: 2,
  SENT: 3,
  DELIVERED: 4,
  READ: 5,
  FAILED: 3,
  CANCELLED: 3,
};

export function canAdvanceMessageStatus(currentStatus: string, nextStatus: string): boolean {
  if (currentStatus === nextStatus) {
    return false;
  }
  if (currentStatus === 'UNKNOWN') {
    return (
      nextStatus === 'SENT' ||
      nextStatus === 'DELIVERED' ||
      nextStatus === 'READ' ||
      nextStatus === 'FAILED' ||
      nextStatus === 'CANCELLED'
    );
  }
  if (nextStatus === 'FAILED') {
    const currentRank = MESSAGE_STATUS_RANK[currentStatus] ?? -1;
    return currentRank < MESSAGE_STATUS_RANK['DELIVERED'] && currentStatus !== 'FAILED';
  }
  if (nextStatus === 'CANCELLED') {
    return (
      currentStatus === 'QUEUED' || currentStatus === 'PROCESSING' || currentStatus === 'UNKNOWN'
    );
  }
  return (MESSAGE_STATUS_RANK[nextStatus] ?? -1) > (MESSAGE_STATUS_RANK[currentStatus] ?? -1);
}

interface MessageStatusUiMeta {
  label: string;
  iconClass: string;
  textClass: string;
}

const MESSAGE_STATUS_UI: Record<string, MessageStatusUiMeta> = {
  QUEUED: { label: 'Waiting to send', iconClass: 'fa-regular fa-clock', textClass: 'text-muted' },
  PROCESSING: {
    label: 'Sending',
    iconClass: 'fa-solid fa-spinner fa-spin',
    textClass: 'text-muted',
  },
  SENT: { label: 'Sent', iconClass: 'fa-solid fa-check', textClass: 'text-muted' },
  DELIVERED: {
    label: 'Delivered',
    iconClass: 'fa-solid fa-check-double',
    textClass: 'text-muted',
  },
  READ: { label: 'Read', iconClass: 'fa-solid fa-check-double', textClass: 'text-primary' },
  FAILED: {
    label: 'Failed',
    iconClass: 'fa-solid fa-circle-exclamation',
    textClass: 'text-danger',
  },
  UNKNOWN: {
    label: 'Status not confirmed',
    iconClass: 'fa-solid fa-circle-question',
    textClass: 'text-warning',
  },
  CANCELLED: { label: 'Cancelled', iconClass: 'fa-solid fa-ban', textClass: 'text-muted' },
};

@Component({
  selector: 'app-inbox',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  styleUrl: './inbox.component.css',
  template: `
    <div class="d-flex justify-content-between align-items-center mb-2 flex-wrap gap-2">
      <div class="d-flex align-items-center gap-2">
        <h1 class="h5 mb-0 fw-semibold">
          <i class="fa-solid fa-inbox text-success me-2"></i>Shared Inbox
        </h1>
        @switch (realtime.connectionState()) {
          @case ('connected') {
            <span class="badge text-bg-success">Live</span>
          }
          @case ('connecting') {
            <span class="badge text-bg-secondary">Connecting</span>
          }
          @case ('reconnecting') {
            <span class="badge text-bg-warning">Reconnecting...</span>
          }
          @default {
            <span class="badge text-bg-light text-dark border">Offline</span>
          }
        }
      </div>
      <div class="d-flex align-items-center gap-2">
        <button
          type="button"
          class="btn btn-outline-secondary btn-sm"
          (click)="refreshAll()"
          [disabled]="loadingConversations()"
        >
          <i class="fa-solid fa-rotate me-1"></i>Refresh
        </button>
      </div>
    </div>

    @if (realtime.authError?.()) {
      <div class="alert alert-warning py-2 small" role="alert">
        <i class="fa-solid fa-lock me-1"></i>{{ realtime.authError?.() }}
      </div>
    }

    @if (errorMessage()) {
      <div class="alert alert-danger py-2 small d-flex justify-content-between align-items-center">
        <span><i class="fa-solid fa-circle-exclamation me-1"></i>{{ errorMessage() }}</span>
        <button
          type="button"
          class="btn-close btn-sm"
          aria-label="Close"
          (click)="errorMessage.set(null)"
        ></button>
      </div>
    }

    <div class="inbox-shell">
      <!-- Left Column: Conversation List -->
      <section class="inbox-col inbox-list-col" [class.hide-mobile]="!!selectedConversation()">
        <div class="p-2 border-bottom bg-light">
          <input
            type="search"
            class="form-control form-control-sm mb-2"
            placeholder="Search contact name or phone..."
            [ngModel]="searchQuery()"
            (ngModelChange)="onSearchChange($event)"
          />
          <div class="btn-group btn-group-sm w-100 mb-2" role="group">
            <button
              type="button"
              class="btn"
              [class.btn-success]="statusFilter() === 'ALL' && !unreadOnly()"
              [class.btn-outline-secondary]="!(statusFilter() === 'ALL' && !unreadOnly())"
              (click)="setListFilter('ALL', false)"
            >
              All
            </button>
            <button
              type="button"
              class="btn"
              [class.btn-success]="unreadOnly()"
              [class.btn-outline-secondary]="!unreadOnly()"
              (click)="setListFilter('ALL', true)"
            >
              Unread
              @if (unreadConversationsCount() > 0) {
                <span class="badge text-bg-light ms-1">{{ unreadConversationsCount() }}</span>
              }
            </button>
            <button
              type="button"
              class="btn"
              [class.btn-success]="statusFilter() === 'OPEN' && !unreadOnly()"
              [class.btn-outline-secondary]="!(statusFilter() === 'OPEN' && !unreadOnly())"
              (click)="setListFilter('OPEN', false)"
            >
              Open
            </button>
            <button
              type="button"
              class="btn"
              [class.btn-success]="statusFilter() === 'CLOSED' && !unreadOnly()"
              [class.btn-outline-secondary]="!(statusFilter() === 'CLOSED' && !unreadOnly())"
              (click)="setListFilter('CLOSED', false)"
            >
              Closed
            </button>
          </div>
          <select
            class="form-select form-select-sm"
            aria-label="Assignment filter"
            [ngModel]="assignmentFilter()"
            (ngModelChange)="onAssignmentFilterChange($event)"
          >
            <option value="all">All assignments</option>
            <option value="mine">Assigned to me</option>
            <option value="unassigned">Unassigned</option>
          </select>
        </div>

        <div class="inbox-scroll">
          @if (loadingConversations() && conversations().length === 0) {
            <div class="text-center text-muted py-4 small">
              <div class="spinner-border spinner-border-sm text-success mb-2"></div>
              <div>Loading conversations...</div>
            </div>
          } @else if (conversations().length === 0) {
            <div class="text-center text-muted py-5 px-3 small">
              <i class="fa-regular fa-comments fs-3 mb-2 d-block"></i>
              No conversations match the current filter.
            </div>
          } @else {
            @for (conv of conversations(); track conv.id) {
              <div
                class="inbox-conv-item p-2"
                [class.active]="selectedConversation()?.id === conv.id"
                (click)="selectConversation(conv)"
              >
                <div class="d-flex justify-content-between align-items-start gap-1">
                  <div class="fw-semibold text-truncate small">
                    {{ conv.contactName || conv.contactPhoneE164 }}
                  </div>
                  <div class="d-flex align-items-center gap-1 flex-shrink-0">
                    @if (conv.unreadCount > 0) {
                      <span class="badge rounded-pill text-bg-success">{{ conv.unreadCount }}</span>
                    }
                    <small class="text-muted">{{ formatTime(conv.lastMessageAt) }}</small>
                  </div>
                </div>
                <div class="text-muted small text-truncate">{{ conv.contactPhoneE164 }}</div>
                <div class="small text-truncate mt-1">
                  {{ conv.lastMessagePreview || 'No messages yet' }}
                </div>
                <div class="d-flex justify-content-between align-items-center mt-1">
                  <span
                    class="badge"
                    [class.text-bg-success]="conv.status === 'OPEN'"
                    [class.text-bg-warning]="conv.status === 'PENDING'"
                    [class.text-bg-secondary]="
                      conv.status === 'CLOSED' || conv.status === 'RESOLVED'
                    "
                  >
                    {{ conv.status }}
                  </span>
                  <small class="text-muted text-truncate ms-2">
                    <i class="fa-solid fa-user-tag me-1"></i>
                    {{ conv.assignedUserName || 'Unassigned' }}
                  </small>
                </div>
              </div>
            }
            @if (conversationsHasMore()) {
              <div class="p-2 text-center">
                <button
                  type="button"
                  class="btn btn-outline-secondary btn-sm w-100"
                  (click)="loadMoreConversations()"
                >
                  Load more
                </button>
              </div>
            }
          }
        </div>
      </section>

      <!-- Center Column: Active Conversation & Composer -->
      <section class="inbox-col inbox-thread-col" [class.hide-mobile]="!selectedConversation()">
        @if (selectedConversation(); as conv) {
          <div
            class="p-2 border-bottom bg-white d-flex justify-content-between align-items-center gap-2"
          >
            <div class="d-flex align-items-center gap-2 min-width-0">
              <button
                type="button"
                class="btn btn-outline-secondary btn-sm d-md-none"
                (click)="clearSelection()"
              >
                <i class="fa-solid fa-arrow-left"></i>
              </button>
              <div class="text-truncate">
                <div class="fw-semibold text-truncate">
                  {{ conv.contactName || conv.contactPhoneE164 }}
                </div>
                <div class="text-muted small">
                  {{ conv.contactPhoneE164 }} · via {{ conv.displayPhoneNumber }}
                </div>
              </div>
            </div>
            <div class="d-flex align-items-center gap-2 flex-shrink-0">
              @if (conv.status === 'CLOSED' || conv.status === 'RESOLVED') {
                <button
                  type="button"
                  class="btn btn-outline-success btn-sm"
                  (click)="changeStatus('OPEN')"
                  [disabled]="updatingStatus()"
                >
                  <i class="fa-solid fa-rotate-left me-1"></i>Reopen
                </button>
              } @else {
                <button
                  type="button"
                  class="btn btn-outline-secondary btn-sm"
                  (click)="changeStatus('CLOSED')"
                  [disabled]="updatingStatus()"
                >
                  <i class="fa-solid fa-check me-1"></i>Close
                </button>
              }
              <button
                type="button"
                class="btn btn-outline-secondary btn-sm d-xl-none"
                (click)="showDetailDrawer.set(!showDetailDrawer())"
              >
                <i class="fa-solid fa-circle-info"></i>
              </button>
            </div>
          </div>

          <div #threadScroll class="inbox-scroll inbox-thread-bg p-3">
            @if (messagesHasMore()) {
              <div class="text-center mb-3">
                <button
                  type="button"
                  class="btn btn-light btn-sm border"
                  (click)="loadOlderMessages()"
                  [disabled]="loadingMessages()"
                >
                  Load older messages
                </button>
              </div>
            }

            @if (loadingMessages() && messages().length === 0) {
              <div class="text-center text-muted py-5 small">
                <div class="spinner-border spinner-border-sm text-success mb-2"></div>
                <div>Loading conversation history...</div>
              </div>
            } @else if (messages().length === 0) {
              <div class="text-center text-muted py-5 small">
                No messages in this conversation yet.
              </div>
            } @else {
              <div class="d-flex flex-column gap-2">
                @for (msg of messages(); track msg.id) {
                  <div
                    class="d-flex"
                    [class.justify-content-start]="msg.direction === 'INBOUND'"
                    [class.justify-content-end]="msg.direction === 'OUTBOUND'"
                  >
                    <div
                      class="msg-bubble shadow-sm"
                      [class.msg-inbound]="msg.direction === 'INBOUND'"
                      [class.msg-outbound]="msg.direction === 'OUTBOUND'"
                    >
                      <div class="small">{{ renderMessageText(msg) }}</div>
                      <div class="d-flex justify-content-end align-items-center gap-2 mt-1">
                        <small class="text-muted">{{ formatTime(msg.createdAt) }}</small>
                        @if (msg.direction === 'OUTBOUND') {
                          @let statusUi = messageStatusUi(msg.status);
                          <small
                            class="fw-semibold d-inline-flex align-items-center gap-1"
                            [class]="statusUi.textClass"
                            [title]="statusTooltip(msg)"
                          >
                            <i [class]="statusUi.iconClass" aria-hidden="true"></i>
                            <span>{{ statusUi.label }}</span>
                          </small>
                        }
                      </div>
                      @if (
                        msg.direction === 'OUTBOUND' &&
                        (msg.status === 'FAILED' ||
                          (msg.status === 'UNKNOWN' && msg.failureMessage))
                      ) {
                        <div
                          class="small mt-1"
                          [class.text-danger]="msg.status === 'FAILED'"
                          [class.text-warning]="msg.status === 'UNKNOWN'"
                          [title]="statusTooltip(msg)"
                        >
                          {{ friendlyFailureMessage(msg) }}
                        </div>
                      }
                      @if (
                        msg.direction === 'OUTBOUND' &&
                        (msg.status === 'FAILED' ||
                          (msg.status === 'UNKNOWN' && msg.failureMessage))
                      ) {
                        <div
                          class="small mt-1"
                          [class.text-danger]="msg.status === 'FAILED'"
                          [class.text-warning]="msg.status === 'UNKNOWN'"
                          [title]="statusTooltip(msg)"
                        >
                          {{ friendlyFailureMessage(msg) }}
                        </div>
                      }
                    </div>
                  </div>
                }
              </div>
            }
          </div>

          <!-- Composer -->
          <div class="p-2 border-top bg-white">
            @if (conv.contactConsentStatus === 'OPTED_OUT') {
              <div class="alert alert-warning py-1 px-2 small mb-2">
                <i class="fa-solid fa-ban me-1"></i>
                Contact has opted out. Outbound messages may be blocked by consent rules.
              </div>
            }

            <div class="d-flex align-items-center gap-2 mb-2">
              <div class="btn-group btn-group-sm">
                <button
                  type="button"
                  class="btn"
                  [class.btn-success]="composerMode() === 'TEXT'"
                  [class.btn-outline-secondary]="composerMode() !== 'TEXT'"
                  (click)="composerMode.set('TEXT')"
                >
                  Text
                </button>
                <button
                  type="button"
                  class="btn"
                  [class.btn-success]="composerMode() === 'TEMPLATE'"
                  [class.btn-outline-secondary]="composerMode() !== 'TEMPLATE'"
                  (click)="composerMode.set('TEMPLATE')"
                >
                  Template
                </button>
              </div>
            </div>

            @if (composerMode() === 'TEXT') {
              <div class="d-flex gap-2">
                <textarea
                  rows="2"
                  class="form-control form-control-sm"
                  placeholder="Type a WhatsApp reply..."
                  [ngModel]="textBody()"
                  (ngModelChange)="textBody.set($event)"
                  (keydown.enter)="onEnterSend($event)"
                ></textarea>
                <button
                  type="button"
                  class="btn btn-success btn-sm px-3 align-self-end"
                  [disabled]="sending() || !textBody().trim()"
                  (click)="sendReply()"
                >
                  <i class="fa-solid fa-paper-plane me-1"></i>Send
                </button>
              </div>
            } @else {
              <div class="d-flex gap-2 flex-wrap">
                <select
                  class="form-select form-select-sm flex-grow-1"
                  [ngModel]="selectedTemplateId()"
                  (ngModelChange)="onSelectTemplate($event)"
                >
                  <option value="">Select approved template...</option>
                  @for (tpl of templates(); track tpl.id) {
                    <option [value]="tpl.id">{{ tpl.name }} ({{ tpl.language }})</option>
                  }
                </select>
                <button
                  type="button"
                  class="btn btn-success btn-sm px-3"
                  [disabled]="sending() || !canSendSelectedTemplate()"
                  (click)="sendTemplateReply()"
                >
                  <i class="fa-solid fa-paper-plane me-1"></i>Send Template
                </button>
              </div>
              @if (selectedTemplateDetails(); as tplDetails) {
                @if (tplDetails.bodyText) {
                  <div class="small text-muted bg-light border rounded p-2 mt-2">
                    @if (tplDetails.headerText) {
                      <div class="fw-semibold text-dark">{{ tplDetails.headerText }}</div>
                    }
                    <div>{{ tplDetails.bodyText }}</div>
                  </div>
                }
                @if (tplDetails.slots.length > 0) {
                  <div class="row g-2 mt-1">
                    @for (slot of tplDetails.slots; track slot.key) {
                      <div class="col-12 col-md-4">
                        <input
                          type="text"
                          class="form-control form-control-sm"
                          [placeholder]="slot.label + ' (required)'"
                          [ngModel]="templateParamValues()[slot.key] ?? ''"
                          (ngModelChange)="setTemplateParamValue(slot.key, $event)"
                        />
                      </div>
                    }
                  </div>
                }
              }
            }
          </div>
        } @else {
          <div
            class="d-flex flex-column align-items-center justify-content-center h-100 text-muted p-4 text-center"
          >
            <i class="fa-brands fa-whatsapp fs-1 text-success mb-2"></i>
            <h2 class="h6 fw-semibold text-dark">Select a conversation</h2>
            <p class="small mb-0">
              Choose a conversation from the left panel to view history, reply, or manage
              assignment.
            </p>
          </div>
        }
      </section>

      <!-- Right Column: Contact & Conversation Details -->
      <aside class="inbox-col inbox-detail-col p-3" [class.show-drawer]="showDetailDrawer()">
        @if (selectedConversation(); as conv) {
          <div class="d-flex justify-content-between align-items-center mb-3">
            <h2 class="h6 mb-0 fw-semibold">Details</h2>
            <button
              type="button"
              class="btn-close btn-sm d-xl-none"
              aria-label="Close"
              (click)="showDetailDrawer.set(false)"
            ></button>
          </div>

          <div class="mb-3">
            <div class="small text-muted">Contact</div>
            <div class="fw-semibold">{{ conv.contactName || 'Unnamed Contact' }}</div>
            <div class="small">{{ conv.contactPhoneE164 }}</div>
            @if (conv.contactEmail) {
              <div class="small text-muted">{{ conv.contactEmail }}</div>
            }
            <div class="mt-1">
              <span
                class="badge"
                [class.text-bg-success]="conv.contactConsentStatus === 'OPTED_IN'"
                [class.text-bg-danger]="conv.contactConsentStatus === 'OPTED_OUT'"
                [class.text-bg-secondary]="conv.contactConsentStatus === 'UNKNOWN'"
              >
                Consent: {{ conv.contactConsentStatus }}
              </span>
            </div>
            <a
              [routerLink]="['/contacts', conv.contactId]"
              class="btn btn-link btn-sm px-0 mt-1 text-decoration-none"
            >
              View contact profile <i class="fa-solid fa-arrow-up-right-from-square ms-1"></i>
            </a>
          </div>

          <hr />

          <div class="mb-3">
            <label for="inbox-status-select" class="form-label small fw-semibold">
              Conversation Status
            </label>
            <select
              id="inbox-status-select"
              class="form-select form-select-sm"
              [ngModel]="conv.status"
              (ngModelChange)="changeStatus($event)"
              [disabled]="updatingStatus()"
            >
              <option value="OPEN">OPEN</option>
              <option value="PENDING">PENDING</option>
              <option value="RESOLVED">RESOLVED</option>
              <option value="CLOSED">CLOSED</option>
            </select>
          </div>

          <div class="mb-3">
            <label for="inbox-assignee-select" class="form-label small fw-semibold">
              Assigned Team Member
            </label>
            <select
              id="inbox-assignee-select"
              class="form-select form-select-sm mb-2"
              [ngModel]="conv.assignedUserId ?? ''"
              (ngModelChange)="assignTo($event || null)"
              [disabled]="updatingAssignment()"
            >
              <option value="">Unassigned</option>
              @for (m of members(); track m.userId) {
                <option [value]="m.userId">{{ m.name }} ({{ m.roleName }})</option>
              }
            </select>
            <div class="d-flex gap-2">
              @if (currentUserId()) {
                <button
                  type="button"
                  class="btn btn-outline-success btn-sm flex-grow-1"
                  (click)="assignTo(currentUserId()!)"
                  [disabled]="updatingAssignment() || conv.assignedUserId === currentUserId()"
                >
                  Assign to me
                </button>
              }
              <button
                type="button"
                class="btn btn-outline-secondary btn-sm"
                (click)="assignTo(null)"
                [disabled]="updatingAssignment() || !conv.assignedUserId"
              >
                Unassign
              </button>
            </div>
          </div>
        } @else {
          <div class="text-muted small">
            Select a conversation to inspect contact and assignment details.
          </div>
        }
      </aside>
    </div>
  `,
})
export class InboxComponent implements OnInit, OnDestroy {
  private readonly inboxService = inject(InboxService);
  private readonly authService = inject(AuthService);
  readonly realtime = inject(InboxRealtimeService);

  private readonly subs = new Subscription();

  readonly conversations = signal<ConversationDto[]>([]);
  readonly conversationsCursor = signal<string | null>(null);
  readonly conversationsHasMore = signal(false);
  readonly unreadConversationsCount = signal(0);

  readonly selectedConversation = signal<ConversationDto | null>(null);
  readonly messages = signal<MessageDto[]>([]);
  readonly messagesCursor = signal<string | null>(null);
  readonly messagesHasMore = signal(false);

  readonly members = signal<InboxMemberDto[]>([]);
  readonly templates = signal<MessageTemplateDto[]>([]);

  readonly searchQuery = signal('');
  readonly statusFilter = signal<'ALL' | ConversationStatusDto>('ALL');
  readonly assignmentFilter = signal<'all' | 'mine' | 'unassigned'>('all');
  readonly unreadOnly = signal(false);

  readonly loadingConversations = signal(false);
  readonly loadingMessages = signal(false);
  private readonly threadScroll = viewChild<ElementRef<HTMLElement>>('threadScroll');
  readonly sending = signal(false);
  readonly updatingStatus = signal(false);
  readonly updatingAssignment = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly showDetailDrawer = signal(false);

  readonly composerMode = signal<'TEXT' | 'TEMPLATE'>('TEXT');
  readonly textBody = signal('');
  readonly selectedTemplateId = signal('');
  readonly templateParamValues = signal<Record<string, string>>({});

  readonly selectedTemplateDetails = computed(() => {
    const id = this.selectedTemplateId();
    if (!id) return null;
    const tpl = this.templates().find((t) => t.id === id);
    return tpl ? extractTemplateParameterSlots(tpl) : null;
  });

  readonly canSendSelectedTemplate = computed(() => {
    const id = this.selectedTemplateId();
    if (!id) return false;
    const details = this.selectedTemplateDetails();
    if (!details || details.slots.length === 0) return true;
    const vals = this.templateParamValues();
    return details.slots.every((s) => (vals[s.key] ?? '').trim().length > 0);
  });

  readonly currentUserId = computed(() => this.authService.user()?.id ?? null);
  private readonly statusPatchCache = new Map<string, Partial<MessageDto>>();
  private readonly conversationMessagesCache = new Map<string, MessageDto[]>();

  @HostListener('document:visibilitychange')
  onVisibilityChange(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      const wasDisconnected = this.realtime.connectionState() !== 'connected';
      this.realtime.ensureConnected();
      if (wasDisconnected) {
        this.refreshAll();
      }
    }
  }

  ngOnInit(): void {
    this.loadConversations();
    this.loadMembers();
    this.loadTemplates();

    this.realtime.connect();
    this.subs.add(
      this.realtime.events$.subscribe((event) => {
        this.handleRealtimeEvent(event);
      }),
    );
    this.subs.add(
      this.realtime.reconnected$.subscribe(() => {
        const active = this.selectedConversation();
        if (active) {
          this.realtime.subscribeConversation(active.id);
        }
        this.refreshAll();
      }),
    );
  }

  ngOnDestroy(): void {
    const active = this.selectedConversation();
    if (active) {
      this.realtime.unsubscribeConversation(active.id);
    }
    this.subs.unsubscribe();
    this.realtime.disconnect();
  }

  refreshAll(): void {
    this.loadConversations();
    const active = this.selectedConversation();
    if (active) {
      this.inboxService.getConversation(active.id).subscribe({
        next: (conv) => {
          if (this.selectedConversation()?.id === active.id) {
            this.selectedConversation.set(conv);
          }
        },
      });
      this.loadMessages(active.id);
    }
  }

  loadConversations(append = false): void {
    this.loadingConversations.set(true);
    this.inboxService
      .listConversations({
        search: this.searchQuery().trim() || undefined,
        status: this.statusFilter(),
        assignment: this.assignmentFilter(),
        unreadOnly: this.unreadOnly(),
        cursor: append ? this.conversationsCursor() : null,
      })
      .subscribe({
        next: (res) => {
          this.conversations.set(append ? [...this.conversations(), ...res.items] : res.items);
          this.conversationsCursor.set(res.nextCursor);
          this.conversationsHasMore.set(res.hasMore);
          this.unreadConversationsCount.set(res.unreadConversations);
          this.loadingConversations.set(false);
        },
        error: (err) => {
          this.loadingConversations.set(false);
          this.handleError(err);
        },
      });
  }

  loadMoreConversations(): void {
    if (this.conversationsHasMore()) {
      this.loadConversations(true);
    }
  }

  loadMembers(): void {
    this.inboxService.listMembers().subscribe({
      next: (items) => this.members.set(items),
      error: () => undefined,
    });
  }

  loadTemplates(): void {
    this.inboxService.listApprovedTemplates().subscribe({
      next: (items) => this.templates.set(items),
      error: () => undefined,
    });
  }

  onSearchChange(value: string): void {
    this.searchQuery.set(value);
    this.loadConversations();
  }

  setListFilter(status: 'ALL' | ConversationStatusDto, unreadOnly: boolean): void {
    this.statusFilter.set(status);
    this.unreadOnly.set(unreadOnly);
    this.loadConversations();
  }

  onAssignmentFilterChange(value: 'all' | 'mine' | 'unassigned'): void {
    this.assignmentFilter.set(value);
    this.loadConversations();
  }

  selectConversation(conv: ConversationDto): void {
    const prev = this.selectedConversation();
    if (prev && prev.id !== conv.id) {
      this.realtime.unsubscribeConversation(prev.id);
      this.messages.set([]);
      this.messagesCursor.set(null);
      this.messagesHasMore.set(false);
    }
    this.selectedConversation.set(conv);
    this.realtime.subscribeConversation(conv.id);
    this.loadMessages(conv.id);

    if (conv.unreadCount > 0) {
      this.inboxService.markRead(conv.id).subscribe({
        next: (updated) => this.upsertConversationInList(updated),
      });
    }
  }

  clearSelection(): void {
    const prev = this.selectedConversation();
    if (prev) {
      this.realtime.unsubscribeConversation(prev.id);
    }
    this.selectedConversation.set(null);
    this.messages.set([]);
    this.showDetailDrawer.set(false);
  }

  loadMessages(conversationId: string, appendOlder = false): void {
    this.loadingMessages.set(true);
    this.inboxService
      .listMessages(conversationId, appendOlder ? this.messagesCursor() : null, 50)
      .subscribe({
        next: (res) => {
          if (this.selectedConversation()?.id !== conversationId) {
            return;
          }
          if (appendOlder) {
            const el = this.threadScroll()?.nativeElement;
            const prevHeight = el?.scrollHeight ?? 0;
            const patchedIncoming = res.items.map((m) => this.applyCachedStatusPatch(m));
            const merged = this.mergeDeduplicatedMessages(patchedIncoming, this.messages());
            this.messages.set(merged);
            this.conversationMessagesCache.set(conversationId, merged);
            if (el) {
              setTimeout(() => {
                el.scrollTop += el.scrollHeight - prevHeight;
              }, 0);
            }
          } else {
            const patched = res.items.map((m) => this.applyCachedStatusPatch(m));
            const existingForConv =
              this.selectedConversation()?.id === conversationId ? this.messages() : [];
            const merged = this.mergeDeduplicatedMessages(existingForConv, patched);
            this.messages.set(merged);
            this.conversationMessagesCache.set(conversationId, merged);
            this.scrollToBottom();
          }
          this.messagesCursor.set(res.nextCursor);
          this.messagesHasMore.set(res.hasMore);
          this.loadingMessages.set(false);
        },
        error: (err) => {
          if (this.selectedConversation()?.id !== conversationId) {
            return;
          }
          this.loadingMessages.set(false);
          this.handleError(err);
        },
      });
  }

  loadOlderMessages(): void {
    const conv = this.selectedConversation();
    if (conv && this.messagesHasMore()) {
      this.loadMessages(conv.id, true);
    }
  }

  onEnterSend(event: Event): void {
    const kbEvent = event as KeyboardEvent;
    if (!kbEvent.shiftKey) {
      kbEvent.preventDefault();
      this.sendReply();
    }
  }

  sendReply(): void {
    const conv = this.selectedConversation();
    const body = this.textBody().trim();
    if (!conv || !body || this.sending()) {
      return;
    }

    this.sending.set(true);
    this.errorMessage.set(null);
    this.inboxService
      .sendText({
        contactId: conv.contactId,
        phoneNumberId: conv.phoneNumberId,
        body,
      })
      .subscribe({
        next: (res) => {
          this.sending.set(false);
          this.textBody.set('');
          const patched = this.applyCachedStatusPatch(res.message);
          this.messages.set(this.mergeDeduplicatedMessages(this.messages(), [patched]));
          this.scrollToBottom();
        },
        error: (err) => {
          this.sending.set(false);
          this.handleError(err);
        },
      });
  }

  onSelectTemplate(templateId: string): void {
    this.selectedTemplateId.set(templateId);
    const tpl = this.templates().find((t) => t.id === templateId);
    const details = tpl ? extractTemplateParameterSlots(tpl) : null;
    const conv = this.selectedConversation();
    const nextValues: Record<string, string> = {};
    if (
      details &&
      details.slots.length > 0 &&
      conv?.contactName &&
      details.slots[0]?.key === 'body:1'
    ) {
      nextValues['body:1'] = conv.contactName;
    }
    this.templateParamValues.set(nextValues);
  }

  setTemplateParamValue(key: string, value: string): void {
    this.templateParamValues.update((prev) => ({ ...prev, [key]: value }));
  }

  sendTemplateReply(): void {
    const conv = this.selectedConversation();
    const templateId = this.selectedTemplateId();
    if (!conv || !templateId || this.sending() || !this.canSendSelectedTemplate()) {
      return;
    }

    const details = this.selectedTemplateDetails();
    const components = details
      ? buildTemplateSendComponents(details.slots, this.templateParamValues())
      : undefined;

    this.sending.set(true);
    this.errorMessage.set(null);
    this.inboxService
      .sendTemplate({
        contactId: conv.contactId,
        phoneNumberId: conv.phoneNumberId,
        templateId,
        ...(components ? { components } : {}),
      })
      .subscribe({
        next: (res) => {
          this.sending.set(false);
          const patched = this.applyCachedStatusPatch(res.message);
          this.messages.set(this.mergeDeduplicatedMessages(this.messages(), [patched]));
          this.scrollToBottom();
        },
        error: (err) => {
          this.sending.set(false);
          this.handleError(err);
        },
      });
  }

  assignTo(assignedUserId: string | null): void {
    const conv = this.selectedConversation();
    if (!conv || this.updatingAssignment()) {
      return;
    }
    this.updatingAssignment.set(true);
    this.inboxService.assignConversation(conv.id, assignedUserId).subscribe({
      next: (updated) => {
        this.updatingAssignment.set(false);
        this.upsertConversationInList(updated);
      },
      error: (err) => {
        this.updatingAssignment.set(false);
        this.handleError(err);
      },
    });
  }

  changeStatus(status: ConversationStatusDto): void {
    const conv = this.selectedConversation();
    if (!conv || this.updatingStatus()) {
      return;
    }
    this.updatingStatus.set(true);
    this.inboxService.updateStatus(conv.id, status).subscribe({
      next: (updated) => {
        this.updatingStatus.set(false);
        this.upsertConversationInList(updated);
      },
      error: (err) => {
        this.updatingStatus.set(false);
        this.handleError(err);
      },
    });
  }

  handleRealtimeEvent(event: RealtimeEventEnvelope): void {
    const payload = event.payload ?? {};
    if (event.eventType === 'message.created') {
      const rawMsg = payload['message'] as MessageDto | undefined;
      if (rawMsg && rawMsg.id) {
        const msg = this.applyCachedStatusPatch(rawMsg);
        if (msg.conversationId === this.selectedConversation()?.id) {
          const el = this.threadScroll()?.nativeElement;
          const nearBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 120;
          this.messages.set(this.mergeDeduplicatedMessages(this.messages(), [msg]));
          if (nearBottom) {
            this.scrollToBottom();
          }
        } else {
          const cached = this.conversationMessagesCache.get(msg.conversationId);
          if (cached) {
            this.conversationMessagesCache.set(
              msg.conversationId,
              this.mergeDeduplicatedMessages(cached, [msg]),
            );
          }
        }
      }
      return;
    }

    if (event.eventType === 'message.status.updated') {
      const messageId = payload['messageId'];
      const status = payload['status'];
      if (typeof messageId === 'string' && typeof status === 'string') {
        const patch: Partial<MessageDto> = {
          status: status as MessageDto['status'],
          ...(typeof payload['updatedAt'] === 'string' ? { updatedAt: payload['updatedAt'] } : {}),
          ...(typeof payload['sentAt'] === 'string' ? { sentAt: payload['sentAt'] } : {}),
          ...(typeof payload['deliveredAt'] === 'string'
            ? { deliveredAt: payload['deliveredAt'] }
            : {}),
          ...(typeof payload['readAt'] === 'string' ? { readAt: payload['readAt'] } : {}),
          ...(typeof payload['failedAt'] === 'string' ? { failedAt: payload['failedAt'] } : {}),
          ...(typeof payload['cancelledAt'] === 'string'
            ? { cancelledAt: payload['cancelledAt'] }
            : {}),
          ...(typeof payload['metaMessageId'] === 'string'
            ? { metaMessageId: payload['metaMessageId'] }
            : {}),
          ...(payload['failureCode'] !== undefined
            ? { failureCode: (payload['failureCode'] as string | null) ?? null }
            : {}),
          ...(payload['failureMessage'] !== undefined
            ? { failureMessage: (payload['failureMessage'] as string | null) ?? null }
            : {}),
        };

        const prevPatch = this.statusPatchCache.get(messageId);
        if (!prevPatch?.status || canAdvanceMessageStatus(prevPatch.status, status)) {
          this.statusPatchCache.set(messageId, { ...prevPatch, ...patch });
        }

        this.messages.update((items) =>
          items.map((m) => (m.id === messageId ? this.mergeMessageWithPatch(m, patch) : m)),
        );

        const convId = payload['conversationId'];
        if (typeof convId === 'string') {
          const cached = this.conversationMessagesCache.get(convId);
          if (cached) {
            this.conversationMessagesCache.set(
              convId,
              cached.map((m) => (m.id === messageId ? this.mergeMessageWithPatch(m, patch) : m)),
            );
          }
        }
      }
      return;
    }

    if (event.eventType === 'conversation.created' || event.eventType === 'conversation.updated') {
      const fullConv = payload['conversation'] as ConversationDto | undefined;
      if (fullConv && fullConv.id) {
        this.upsertConversationInList(fullConv);
        return;
      }
      const convId = payload['conversationId'];
      if (typeof convId === 'string') {
        this.conversations.update((items) =>
          items.map((c) =>
            c.id === convId
              ? {
                  ...c,
                  lastMessagePreview:
                    typeof payload['lastMessagePreview'] === 'string'
                      ? payload['lastMessagePreview']
                      : c.lastMessagePreview,
                  lastMessageAt:
                    typeof payload['lastMessageAt'] === 'string'
                      ? payload['lastMessageAt']
                      : c.lastMessageAt,
                  status:
                    typeof payload['status'] === 'string'
                      ? (payload['status'] as ConversationStatusDto)
                      : c.status,
                }
              : c,
          ),
        );
      }
      return;
    }

    if (
      event.eventType === 'conversation.assigned' ||
      event.eventType === 'conversation.closed' ||
      event.eventType === 'conversation.reopened'
    ) {
      const convId = payload['conversationId'];
      if (typeof convId === 'string') {
        const patch: Partial<ConversationDto> = {};
        if (event.eventType === 'conversation.assigned') {
          patch.assignedUserId =
            typeof payload['assignedUserId'] === 'string' ? payload['assignedUserId'] : null;
          patch.assignedUserName =
            typeof payload['assignedUserName'] === 'string' ? payload['assignedUserName'] : null;
          patch.assignedUserEmail =
            typeof payload['assignedUserEmail'] === 'string' ? payload['assignedUserEmail'] : null;
        } else {
          if (typeof payload['status'] === 'string') {
            patch.status = payload['status'] as ConversationStatusDto;
          }
          patch.closedAt = typeof payload['closedAt'] === 'string' ? payload['closedAt'] : null;
        }
        this.conversations.update((items) =>
          items.map((c) => (c.id === convId ? { ...c, ...patch } : c)),
        );
        if (this.selectedConversation()?.id === convId) {
          this.selectedConversation.update((c) => (c ? { ...c, ...patch } : c));
        }
      }
      return;
    }

    if (event.eventType === 'conversation.unread.updated') {
      const convId = payload['conversationId'];
      const unreadCount = payload['unreadCount'];
      if (typeof convId === 'string' && typeof unreadCount === 'number') {
        this.conversations.update((items) =>
          items.map((c) => (c.id === convId ? { ...c, unreadCount } : c)),
        );
        if (this.selectedConversation()?.id === convId) {
          this.selectedConversation.update((c) => (c ? { ...c, unreadCount } : c));
        }
        this.unreadConversationsCount.set(
          this.conversations().filter((c) => c.unreadCount > 0).length,
        );
      }
    }
  }

  private scrollToBottom(): void {
    setTimeout(() => {
      const el = this.threadScroll()?.nativeElement;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    }, 0);
  }

  private mergeMessageWithPatch(msg: MessageDto, patch: Partial<MessageDto>): MessageDto {
    if (!patch.status) {
      return msg;
    }
    if (msg.status === patch.status) {
      return {
        ...msg,
        updatedAt: patch.updatedAt ?? msg.updatedAt,
        sentAt: patch.sentAt ?? msg.sentAt,
        deliveredAt: patch.deliveredAt ?? msg.deliveredAt,
        readAt: patch.readAt ?? msg.readAt,
        failedAt: patch.failedAt ?? msg.failedAt,
        cancelledAt: patch.cancelledAt ?? msg.cancelledAt,
        metaMessageId: patch.metaMessageId ?? msg.metaMessageId,
        failureCode: patch.failureCode !== undefined ? patch.failureCode : msg.failureCode,
        failureMessage:
          patch.failureMessage !== undefined ? patch.failureMessage : msg.failureMessage,
      };
    }
    if (!canAdvanceMessageStatus(msg.status, patch.status)) {
      return msg;
    }
    return {
      ...msg,
      ...patch,
      status: patch.status,
    };
  }

  private applyCachedStatusPatch(msg: MessageDto): MessageDto {
    const cached = this.statusPatchCache.get(msg.id);
    return cached ? this.mergeMessageWithPatch(msg, cached) : msg;
  }

  private mergeDeduplicatedMessages(existing: MessageDto[], incoming: MessageDto[]): MessageDto[] {
    const byId = new Map<string, MessageDto>();
    for (const m of existing) byId.set(m.id, m);
    for (const m of incoming) {
      const prev = byId.get(m.id);
      if (!prev) {
        byId.set(m.id, m);
      } else if (canAdvanceMessageStatus(prev.status, m.status) || prev.status === m.status) {
        byId.set(m.id, this.mergeMessageWithPatch(prev, m));
      } else {
        byId.set(m.id, this.mergeMessageWithPatch(m, prev));
      }
    }
    return Array.from(byId.values()).sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );
  }

  messageStatusUi(status: string): MessageStatusUiMeta {
    return (
      MESSAGE_STATUS_UI[status] ?? {
        label: status,
        iconClass: 'fa-solid fa-circle-info',
        textClass: 'text-muted',
      }
    );
  }

  friendlyFailureMessage(msg: MessageDto): string {
    if (msg.status === 'UNKNOWN') {
      return 'Delivery status could not be confirmed yet.';
    }
    const raw = msg.failureMessage?.trim();
    if (!raw) {
      return 'Message could not be sent. Please check the number or WhatsApp connection.';
    }
    return raw;
  }

  statusTooltip(msg: MessageDto): string {
    const parts: string[] = [this.messageStatusUi(msg.status).label];
    if (msg.failureCode) {
      parts.push(`Code: ${msg.failureCode}`);
    }
    if (msg.failureMessage) {
      parts.push(msg.failureMessage);
    }
    return parts.join(' — ');
  }

  private upsertConversationInList(updated: ConversationDto): void {
    if (this.selectedConversation()?.id === updated.id) {
      this.selectedConversation.set(updated);
    }
    this.conversations.update((items) => {
      const exists = items.some((c) => c.id === updated.id);
      const next = exists
        ? items.map((c) => (c.id === updated.id ? updated : c))
        : [updated, ...items];
      return [...next].sort((a, b) => {
        const ta = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
        const tb = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
        return tb - ta;
      });
    });
    this.unreadConversationsCount.set(this.conversations().filter((c) => c.unreadCount > 0).length);
  }

  renderMessageText(msg: MessageDto): string {
    if (msg.type === 'TEMPLATE') {
      return `[Template] ${msg.templateName ?? 'Template message'}`;
    }
    if (typeof msg.payload?.['body'] === 'string') {
      return msg.payload['body'];
    }
    const textObj = msg.payload?.['text'] as Record<string, unknown> | undefined;
    if (textObj && typeof textObj['body'] === 'string') {
      return textObj['body'];
    }
    return `[${msg.type}]`;
  }

  formatTime(iso: string | null): string {
    if (!iso) return '';
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  private handleError(err: unknown): void {
    if (err instanceof HttpErrorResponse) {
      this.errorMessage.set(String(err.error?.error?.message ?? 'Inbox request failed.'));
      return;
    }
    this.errorMessage.set('Inbox request failed.');
  }
}
