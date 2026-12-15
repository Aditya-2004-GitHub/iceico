import { CommonModule } from '@angular/common';
import { HttpErrorResponse, HttpEventType } from '@angular/common/http';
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
  QuotedMessagePreviewDto,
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

const OUTBOUND_MEDIA_MAX_BYTES = {
  IMAGE: 5 * 1024 * 1024,
  DOCUMENT: 100 * 1024 * 1024,
  VIDEO: 16 * 1024 * 1024,
} as const;

const OUTBOUND_MEDIA_MAX_CAPTION_LENGTH = 1024;

type OutboundMediaType = keyof typeof OUTBOUND_MEDIA_MAX_BYTES;

interface PendingOutboundAttachment {
  file: File;
  mediaType: OutboundMediaType;
  previewUrl: string | null;
  uploadedMediaAssetId: string | null;
  idempotencyKey: string;
}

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
        @if (canViewTeam()) {
          <a routerLink="/settings/team" class="btn btn-outline-success btn-sm">
            <i class="fa-solid fa-users-gear me-1"></i>Team
          </a>
        }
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
          @if (canReadAllConversations()) {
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
          } @else {
            <div class="small text-muted d-flex align-items-center gap-1">
              <i class="fa-solid fa-user-check text-success"></i>
              <span>Assigned to me</span>
            </div>
          }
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
              @if (!canReadAllConversations()) {
                No conversations are currently assigned to you.
              } @else {
                No conversations match the current filter.
              }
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
                      [attr.data-message-id]="msg.id"
                      [class.msg-inbound]="msg.direction === 'INBOUND'"
                      [class.msg-outbound]="msg.direction === 'OUTBOUND'"
                      [class.msg-bubble-highlight]="highlightedMessageId() === msg.id"
                    >
                      @if (msg.replyToMessage; as quoted) {
                        <button
                          type="button"
                          class="inbox-quote-box"
                          (click)="scrollToQuotedMessage(quoted.id)"
                        >
                          <div class="fw-semibold text-success text-truncate">
                            {{
                              quoted.senderName ||
                                (quoted.direction === 'OUTBOUND' ? 'You' : 'Customer')
                            }}
                          </div>
                          <div class="text-muted inbox-quote-text">
                            {{ quotedPreviewLabel(quoted) }}
                          </div>
                        </button>
                      } @else if (msg.replyToMetaMessageId) {
                        <div class="inbox-quote-box text-muted fst-italic">
                          Original message unavailable
                        </div>
                      }
                      @if (msg.type === 'IMAGE') {
                        @if (!msg.mediaAssetId) {
                          <div
                            class="inbox-media-placeholder small text-muted d-flex align-items-center gap-2"
                          >
                            <span
                              class="spinner-border spinner-border-sm text-success"
                              aria-hidden="true"
                            ></span>
                            <span>Receiving image...</span>
                          </div>
                        } @else {
                          @let mediaEntry = mediaStateMap()[msg.mediaAssetId];
                          @if (!mediaEntry || mediaEntry.status === 'loading') {
                            <div
                              class="inbox-media-placeholder small text-muted d-flex align-items-center gap-2"
                            >
                              <span
                                class="spinner-border spinner-border-sm text-success"
                                aria-hidden="true"
                              ></span>
                              <span>Loading image...</span>
                            </div>
                          } @else if (mediaEntry.status === 'ready' && mediaEntry.objectUrl) {
                            <button
                              type="button"
                              class="inbox-media-img-btn"
                              aria-label="Open full image preview"
                              (click)="openImagePreview(msg.mediaAssetId, messageCaption(msg))"
                            >
                              <img
                                [src]="mediaEntry.objectUrl"
                                [alt]="messageCaption(msg) || 'WhatsApp image attachment'"
                                class="inbox-media-img"
                              />
                            </button>
                          } @else {
                            <div
                              class="inbox-media-placeholder small text-danger d-flex align-items-center gap-2"
                            >
                              <i class="fa-solid fa-image" aria-hidden="true"></i>
                              <span>{{ mediaEntry.errorMessage || 'Unable to load image.' }}</span>
                            </div>
                          }
                        }
                        @if (messageCaption(msg)) {
                          <div class="small mt-1">{{ messageCaption(msg) }}</div>
                        }
                      } @else if (msg.type === 'DOCUMENT') {
                        <div class="inbox-doc-card">
                          <div class="d-flex align-items-center gap-2">
                            <i
                              class="fa-regular fa-file-pdf fs-4 text-danger flex-shrink-0"
                              aria-hidden="true"
                            ></i>
                            <div class="min-width-0 flex-grow-1">
                              <div
                                class="small fw-semibold text-truncate"
                                [title]="documentFilename(msg)"
                              >
                                {{ documentFilename(msg) }}
                              </div>
                              @if (documentFileSizeLabel(msg)) {
                                <div class="text-muted" style="font-size: 0.72rem">
                                  {{ documentFileSizeLabel(msg) }}
                                </div>
                              }
                            </div>
                          </div>
                          <div class="mt-2">
                            @if (!msg.mediaAssetId) {
                              <div class="small text-muted d-flex align-items-center gap-1">
                                <span
                                  class="spinner-border spinner-border-sm text-success"
                                  aria-hidden="true"
                                ></span>
                                <span>Receiving document...</span>
                              </div>
                            } @else {
                              <button
                                type="button"
                                class="btn btn-outline-success btn-sm w-100"
                                [disabled]="pdfLoadingId() === msg.id"
                                (click)="downloadDocument(msg)"
                              >
                                @if (pdfLoadingId() === msg.id) {
                                  <span
                                    class="spinner-border spinner-border-sm me-1"
                                    aria-hidden="true"
                                  ></span>
                                  Downloading...
                                } @else {
                                  <i class="fa-solid fa-download me-1" aria-hidden="true"></i>
                                  Download PDF
                                }
                              </button>
                            }
                          </div>
                          @if (pdfErrors()[msg.id]) {
                            <div class="small text-danger mt-1">{{ pdfErrors()[msg.id] }}</div>
                          }
                        </div>
                        @if (messageCaption(msg)) {
                          <div class="small mt-1">{{ messageCaption(msg) }}</div>
                        }
                      } @else if (msg.type === 'VIDEO') {
                        @if (!msg.mediaAssetId) {
                          <div
                            class="inbox-media-placeholder small text-muted d-flex align-items-center gap-2"
                          >
                            <span
                              class="spinner-border spinner-border-sm text-success"
                              aria-hidden="true"
                            ></span>
                            <span>Receiving video...</span>
                          </div>
                        } @else {
                          @let videoEntry = mediaStateMap()[msg.mediaAssetId];
                          @if (!videoEntry || videoEntry.status === 'loading') {
                            <div
                              class="inbox-media-placeholder small text-muted d-flex align-items-center gap-2"
                            >
                              <span
                                class="spinner-border spinner-border-sm text-success"
                                aria-hidden="true"
                              ></span>
                              <span>Loading video...</span>
                            </div>
                          } @else if (videoEntry.status === 'ready' && videoEntry.objectUrl) {
                            <video
                              [src]="videoEntry.objectUrl"
                              controls
                              preload="metadata"
                              class="inbox-media-video"
                              [attr.aria-label]="videoFilename(msg)"
                            ></video>
                          } @else {
                            <div
                              class="inbox-media-placeholder small text-danger d-flex align-items-center gap-2"
                            >
                              <i class="fa-solid fa-film" aria-hidden="true"></i>
                              <span>{{ videoEntry.errorMessage || 'Unable to load video.' }}</span>
                            </div>
                          }
                        }
                        @if (messageCaption(msg)) {
                          <div class="small mt-1">{{ messageCaption(msg) }}</div>
                        }
                      } @else {
                        <div class="small">{{ renderMessageText(msg) }}</div>
                      }
                      <div class="d-flex justify-content-end align-items-center gap-2 mt-1">
                        @if (msg.metaMessageId) {
                          <button
                            type="button"
                            class="btn btn-link btn-sm p-0 text-muted msg-reply-btn me-auto"
                            title="Reply to this message"
                            aria-label="Reply to this message"
                            (click)="startReplyTo(msg)"
                          >
                            <i class="fa-solid fa-reply me-1" aria-hidden="true"></i>Reply
                          </button>
                        }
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

            @if (replyTarget(); as target) {
              <div
                class="inbox-composer-reply mb-2 d-flex justify-content-between align-items-start gap-2"
              >
                <div class="min-width-0 flex-grow-1">
                  <div class="small fw-semibold text-success text-truncate">
                    Replying to {{ replyTargetSenderName(target) }}
                  </div>
                  <div class="small text-muted text-truncate">
                    {{ replyTargetPreviewText(target) }}
                  </div>
                </div>
                <button
                  type="button"
                  class="btn-close btn-close-sm flex-shrink-0"
                  aria-label="Cancel reply"
                  (click)="clearReplyTarget()"
                ></button>
              </div>
            }

            @if (!canSendMessages()) {
              <div class="small text-muted py-2 text-center bg-light rounded border">
                <i class="fa-solid fa-eye me-1"></i>Read-only access: you cannot send replies in
                this conversation.
              </div>
            } @else {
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
                  @if (canReadTemplates()) {
                    <button
                      type="button"
                      class="btn"
                      [class.btn-success]="composerMode() === 'TEMPLATE'"
                      [class.btn-outline-secondary]="composerMode() !== 'TEMPLATE'"
                      (click)="composerMode.set('TEMPLATE')"
                    >
                      Template
                    </button>
                  }
                </div>
              </div>

              @if (composerMode() === 'TEXT') {
                @if (attachmentError(); as attErr) {
                  <div
                    class="alert alert-danger py-1 px-2 small mb-2 d-flex justify-content-between align-items-center"
                  >
                    <span>{{ attErr }}</span>
                    <button
                      type="button"
                      class="btn-close btn-close-sm"
                      aria-label="Dismiss attachment error"
                      (click)="attachmentError.set(null)"
                    ></button>
                  </div>
                }

                @if (pendingAttachment(); as attachment) {
                  <div class="inbox-composer-preview mb-2">
                    <div class="d-flex align-items-start justify-content-between gap-2">
                      <div class="d-flex align-items-center gap-2 min-width-0 flex-grow-1">
                        @if (attachment.mediaType === 'IMAGE' && attachment.previewUrl) {
                          <img
                            [src]="attachment.previewUrl"
                            [alt]="attachment.file.name"
                            class="inbox-composer-preview-img flex-shrink-0"
                          />
                        } @else if (attachment.mediaType === 'VIDEO' && attachment.previewUrl) {
                          <video
                            [src]="attachment.previewUrl"
                            controls
                            class="inbox-composer-preview-video flex-shrink-0"
                          ></video>
                        } @else {
                          <i
                            class="fa-regular fa-file-pdf fs-3 text-danger flex-shrink-0"
                            aria-hidden="true"
                          ></i>
                        }
                        <div class="min-width-0 flex-grow-1">
                          <div
                            class="small fw-semibold text-truncate"
                            [title]="attachment.file.name"
                          >
                            {{ attachment.file.name }}
                          </div>
                          <div class="text-muted" style="font-size: 0.75rem">
                            {{ attachment.mediaType }} &middot;
                            {{ formatFileSize(attachment.file.size) }}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        class="btn btn-outline-secondary btn-sm flex-shrink-0"
                        aria-label="Remove attachment"
                        [disabled]="uploadingMedia() || sending()"
                        (click)="clearPendingAttachment()"
                      >
                        <i class="fa-solid fa-xmark" aria-hidden="true"></i>
                      </button>
                    </div>
                    @if (uploadingMedia()) {
                      <div class="mt-2">
                        <div class="d-flex justify-content-between small text-muted mb-1">
                          <span>Uploading {{ attachment.file.name }}...</span>
                          <span>{{ uploadProgress() }}%</span>
                        </div>
                        <div class="progress" style="height: 6px">
                          <div
                            class="progress-bar bg-success"
                            role="progressbar"
                            [style.width.%]="uploadProgress()"
                            [attr.aria-valuenow]="uploadProgress()"
                            aria-valuemin="0"
                            aria-valuemax="100"
                          ></div>
                        </div>
                      </div>
                    }
                  </div>
                }

                <input
                  #attachmentInput
                  type="file"
                  class="d-none"
                  accept=".jpg,.jpeg,.png,.pdf,.mp4,.3gp,image/jpeg,image/png,application/pdf,video/mp4,video/3gpp"
                  (change)="onAttachmentSelected($event)"
                />

                <div class="d-flex gap-2">
                  <button
                    type="button"
                    class="btn btn-outline-secondary btn-sm align-self-end"
                    title="Attach image, PDF, or video"
                    aria-label="Attach image, PDF, or video"
                    [disabled]="uploadingMedia() || sending()"
                    (click)="openAttachmentPicker()"
                  >
                    <i class="fa-solid fa-paperclip" aria-hidden="true"></i>
                  </button>
                  <textarea
                    rows="2"
                    class="form-control form-control-sm"
                    [placeholder]="
                      pendingAttachment()
                        ? 'Add an optional caption...'
                        : 'Type a WhatsApp reply...'
                    "
                    [ngModel]="textBody()"
                    (ngModelChange)="textBody.set($event)"
                    (keydown.enter)="onEnterSend($event)"
                  ></textarea>
                  <button
                    type="button"
                    class="btn btn-success btn-sm px-3 align-self-end"
                    [disabled]="
                      uploadingMedia() || sending() || (!pendingAttachment() && !textBody().trim())
                    "
                    (click)="sendReply()"
                  >
                    @if (uploadingMedia()) {
                      <span class="spinner-border spinner-border-sm me-1" aria-hidden="true"></span
                      >Uploading...
                    } @else if (sending()) {
                      <span class="spinner-border spinner-border-sm me-1" aria-hidden="true"></span
                      >Sending...
                    } @else {
                      <i class="fa-solid fa-paper-plane me-1"></i>Send
                    }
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
                  @if (tplDetails.headerFormat === 'IMAGE') {
                    <div class="mt-2 p-2 bg-light border rounded">
                      <div
                        class="d-flex justify-content-between align-items-center gap-2 flex-wrap"
                      >
                        <label for="inboxTemplateHeaderImage" class="small fw-semibold mb-0">
                          Header Image <span class="text-danger">*</span>
                        </label>
                        @if (!templateHeaderMediaAssetId()) {
                          <input
                            id="inboxTemplateHeaderImage"
                            type="file"
                            class="form-control form-control-sm"
                            style="max-width: 260px"
                            accept=".jpg,.jpeg,.png,image/jpeg,image/png"
                            [disabled]="uploadingTemplateHeader() || sending()"
                            (change)="onTemplateHeaderImageSelected($event)"
                          />
                        }
                      </div>
                      @if (uploadingTemplateHeader()) {
                        <div class="small text-muted mt-1">
                          <span
                            class="spinner-border spinner-border-sm text-success me-1"
                            aria-hidden="true"
                          ></span>
                          Uploading header image...
                        </div>
                      }
                      @if (templateHeaderError()) {
                        <div class="small text-danger mt-1">{{ templateHeaderError() }}</div>
                      }
                      @if (templateHeaderMediaAssetId()) {
                        <div class="d-flex align-items-center justify-content-between gap-2 mt-1">
                          <div class="d-flex align-items-center gap-2 min-width-0">
                            @if (templateHeaderPreviewUrl()) {
                              <img
                                [src]="templateHeaderPreviewUrl()"
                                [alt]="templateHeaderFilename() || 'Template header preview'"
                                class="rounded border"
                                style="width: 36px; height: 36px; object-fit: cover"
                              />
                            }
                            <span class="small text-truncate">
                              {{ templateHeaderFilename() || 'Uploaded header image' }}
                            </span>
                          </div>
                          <button
                            type="button"
                            class="btn btn-outline-danger btn-sm py-0 px-2"
                            [disabled]="sending() || uploadingTemplateHeader()"
                            (click)="clearTemplateHeaderImage()"
                          >
                            Remove
                          </button>
                        </div>
                      }
                    </div>
                  }
                  @if (tplDetails.bodyText) {
                    <div class="small text-muted bg-light border rounded p-2 mt-2">
                      @if (tplDetails.headerText) {
                        <div class="fw-semibold text-dark">{{ tplDetails.headerText }}</div>
                      }
                      <div>{{ tplDetails.bodyText }}</div>
                    </div>
                  }
                  @if (tplDetails.carouselCards.length > 0) {
                    <div class="mt-2 d-flex flex-column gap-2">
                      @for (card of tplDetails.carouselCards; track card.cardIndex) {
                        <div class="p-2 bg-light border rounded">
                          <div class="small fw-semibold text-dark mb-1">
                            Card {{ card.cardIndex + 1 }}
                            @if (card.headerFormat === 'IMAGE') {
                              <span class="text-danger">*</span>
                            }
                          </div>
                          @if (card.bodyText) {
                            <div class="small text-muted mb-2">{{ card.bodyText }}</div>
                          }
                          @if (card.headerFormat === 'IMAGE') {
                            @if (!carouselCardMedia()[card.cardIndex]) {
                              <input
                                [id]="'inboxCarouselCardImage-' + card.cardIndex"
                                type="file"
                                class="form-control form-control-sm"
                                style="max-width: 280px"
                                accept=".jpg,.jpeg,.png,image/jpeg,image/png"
                                [disabled]="
                                  uploadingCarouselCardIndex() === card.cardIndex || sending()
                                "
                                (change)="onCarouselCardImageSelected(card.cardIndex, $event)"
                              />
                            } @else {
                              @if (carouselCardMedia()[card.cardIndex]; as cardMedia) {
                                <div
                                  class="d-flex align-items-center justify-content-between gap-2"
                                >
                                  <div class="d-flex align-items-center gap-2 min-width-0">
                                    @if (cardMedia.previewUrl) {
                                      <img
                                        [src]="cardMedia.previewUrl"
                                        [alt]="cardMedia.filename"
                                        class="rounded border"
                                        style="width: 36px; height: 36px; object-fit: cover"
                                      />
                                    }
                                    <span class="small text-truncate">{{
                                      cardMedia.filename
                                    }}</span>
                                  </div>
                                  <button
                                    type="button"
                                    class="btn btn-outline-danger btn-sm py-0 px-2"
                                    [disabled]="sending()"
                                    (click)="clearCarouselCardImage(card.cardIndex)"
                                  >
                                    Remove
                                  </button>
                                </div>
                              }
                            }
                            @if (uploadingCarouselCardIndex() === card.cardIndex) {
                              <div class="small text-muted mt-1">
                                <span
                                  class="spinner-border spinner-border-sm text-success me-1"
                                  aria-hidden="true"
                                ></span>
                                Uploading card {{ card.cardIndex + 1 }} image...
                              </div>
                            }
                            @if (carouselCardErrors()[card.cardIndex]) {
                              <div class="small text-danger mt-1">
                                {{ carouselCardErrors()[card.cardIndex] }}
                              </div>
                            }
                          }
                        </div>
                      }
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
            @if (canManageStatus()) {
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
            } @else {
              <div class="small text-muted">{{ conv.status }}</div>
            }
          </div>

          <div class="mb-3">
            <label for="inbox-assignee-select" class="form-label small fw-semibold">
              Assigned Team Member
            </label>
            @if (canAssignConversations()) {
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
            } @else {
              <div class="small text-muted">
                {{ conv.assignedUserName || 'Unassigned' }}
              </div>
            }
          </div>
        } @else {
          <div class="text-muted small">
            Select a conversation to inspect contact and assignment details.
          </div>
        }
      </aside>
    </div>

    @if (activeImagePreview(); as preview) {
      <div
        class="inbox-lightbox-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="Image preview"
        (click)="closeImagePreview()"
      >
        <div class="inbox-lightbox-dialog" (click)="$event.stopPropagation()">
          <div class="d-flex justify-content-end w-100">
            <button
              type="button"
              class="btn btn-light btn-sm"
              aria-label="Close image preview"
              (click)="closeImagePreview()"
            >
              <i class="fa-solid fa-xmark me-1" aria-hidden="true"></i>Close
            </button>
          </div>
          <img
            [src]="preview.objectUrl"
            [alt]="preview.caption || 'Full image preview'"
            class="inbox-lightbox-img"
          />
          @if (preview.caption) {
            <div class="text-white small text-center px-2">{{ preview.caption }}</div>
          }
        </div>
      </div>
    }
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
  readonly replyTarget = signal<MessageDto | null>(null);
  readonly highlightedMessageId = signal<string | null>(null);
  private highlightTimer: ReturnType<typeof setTimeout> | null = null;
  readonly pendingAttachment = signal<PendingOutboundAttachment | null>(null);
  readonly uploadingMedia = signal(false);
  readonly uploadProgress = signal(0);
  readonly attachmentError = signal<string | null>(null);
  private readonly attachmentInput = viewChild<ElementRef<HTMLInputElement>>('attachmentInput');
  private mediaUploadSub: Subscription | null = null;
  private mediaSendSub: Subscription | null = null;
  readonly selectedTemplateId = signal('');
  readonly templateParamValues = signal<Record<string, string>>({});
  readonly templateHeaderMediaAssetId = signal<string | null>(null);
  readonly templateHeaderFilename = signal<string | null>(null);
  readonly templateHeaderPreviewUrl = signal<string | null>(null);
  readonly uploadingTemplateHeader = signal(false);
  readonly templateHeaderError = signal<string | null>(null);
  private templateHeaderUploadSub: Subscription | null = null;
  readonly carouselCardMedia = signal<
    Record<number, { assetId: string; filename: string; previewUrl: string | null }>
  >({});
  readonly uploadingCarouselCardIndex = signal<number | null>(null);
  readonly carouselCardErrors = signal<Record<number, string>>({});
  private readonly carouselCardUploadSubs = new Map<number, Subscription>();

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
    if (details?.headerFormat === 'IMAGE' && !this.templateHeaderMediaAssetId()) {
      return false;
    }
    if (details && details.carouselCards.length > 0) {
      if (this.uploadingCarouselCardIndex() !== null) return false;
      const mediaMap = this.carouselCardMedia();
      const missingCardImage = details.carouselCards.some(
        (c) => c.headerFormat === 'IMAGE' && !mediaMap[c.cardIndex]?.assetId,
      );
      if (missingCardImage) return false;
    }
    if (!details || details.slots.length === 0) return true;
    const vals = this.templateParamValues();
    return details.slots.every((s) => (vals[s.key] ?? '').trim().length > 0);
  });

  readonly currentUserId = computed(() => this.authService.user()?.id ?? null);
  readonly canReadAllConversations = computed(() =>
    this.authService.hasPermission('inbox:read_all'),
  );
  readonly canAssignConversations = computed(() => this.authService.hasPermission('inbox:assign'));
  readonly canManageStatus = computed(() => this.authService.hasPermission('inbox:manage_status'));
  readonly canSendMessages = computed(() => this.authService.hasPermission('messages:send'));
  readonly canReadTemplates = computed(() => this.authService.hasPermission('templates:read'));
  readonly canViewTeam = computed(() => this.authService.hasPermission('team:read'));
  private readonly statusPatchCache = new Map<string, Partial<MessageDto>>();
  private readonly conversationMessagesCache = new Map<string, MessageDto[]>();
  readonly mediaStateMap = signal<
    Record<
      string,
      {
        status: 'loading' | 'ready' | 'error';
        objectUrl: string | null;
        errorMessage?: string | null;
      }
    >
  >({});
  readonly activeImagePreview = signal<{
    mediaAssetId: string;
    objectUrl: string;
    caption: string | null;
  } | null>(null);
  readonly pdfLoadingId = signal<string | null>(null);
  readonly pdfErrors = signal<Record<string, string>>({});
  private readonly activeMediaSubs = new Map<string, Subscription>();
  private readonly loadedImageBlobs = new Map<string, Blob>();
  private pdfDownloadSub: Subscription | null = null;
  private isDestroyed = false;

  @HostListener('document:keydown.escape')
  onEscapeKey(): void {
    if (this.activeImagePreview()) {
      this.closeImagePreview();
    }
  }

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
    if (this.canAssignConversations() || this.canReadAllConversations()) {
      this.loadMembers();
    }
    if (this.canReadTemplates()) {
      this.loadTemplates();
    }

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
    this.isDestroyed = true;
    const active = this.selectedConversation();
    if (active) {
      this.realtime.unsubscribeConversation(active.id);
    }
    this.clearMediaResources();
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
      this.clearMediaResources();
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
    this.clearMediaResources();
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
            this.syncInboundImages();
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
            this.syncInboundImages();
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
    const attachment = this.pendingAttachment();
    if (!conv || this.sending() || this.uploadingMedia()) {
      return;
    }

    if (attachment) {
      const caption = this.textBody().trim();
      if (caption.length > OUTBOUND_MEDIA_MAX_CAPTION_LENGTH) {
        this.attachmentError.set(
          `Caption must be at most ${OUTBOUND_MEDIA_MAX_CAPTION_LENGTH} characters.`,
        );
        return;
      }
      this.sendMediaAttachment(conv, attachment, caption);
      return;
    }

    const body = this.textBody().trim();
    if (!body) {
      return;
    }

    this.sending.set(true);
    this.errorMessage.set(null);
    this.inboxService
      .sendText({
        contactId: conv.contactId,
        phoneNumberId: conv.phoneNumberId,
        body,
        ...(this.replyTarget()?.id ? { replyToMessageId: this.replyTarget()!.id } : {}),
      })
      .subscribe({
        next: (res) => {
          this.sending.set(false);
          this.textBody.set('');
          this.clearReplyTarget();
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

  openAttachmentPicker(): void {
    if (this.uploadingMedia() || this.sending()) {
      return;
    }
    this.attachmentInput()?.nativeElement.click();
  }

  onAttachmentSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0] ?? null;
    if (input) {
      input.value = '';
    }
    if (!file) {
      return;
    }

    this.attachmentError.set(null);
    const resolvedType = this.resolveOutboundMediaType(file);
    if (!resolvedType) {
      this.attachmentError.set(
        'Unsupported file format. Allowed: JPG, JPEG, PNG images; PDF documents; MP4 or 3GP videos.',
      );
      return;
    }

    if (file.size <= 0) {
      this.attachmentError.set('Selected file is empty.');
      return;
    }

    const maxBytes = OUTBOUND_MEDIA_MAX_BYTES[resolvedType];
    if (file.size > maxBytes) {
      this.attachmentError.set(
        `${resolvedType} file exceeds the maximum allowed size of ${this.formatFileSize(maxBytes)}.`,
      );
      return;
    }

    this.clearPendingAttachment();
    this.clearTemplateHeaderImage();
    this.clearAllCarouselCardImages();
    const previewUrl =
      resolvedType === 'IMAGE' || resolvedType === 'VIDEO' ? URL.createObjectURL(file) : null;
    this.pendingAttachment.set({
      file,
      mediaType: resolvedType,
      previewUrl,
      uploadedMediaAssetId: null,
      idempotencyKey: this.generateMediaIdempotencyKey(),
    });
  }

  clearPendingAttachment(): void {
    const current = this.pendingAttachment();
    if (current?.previewUrl) {
      URL.revokeObjectURL(current.previewUrl);
    }
    this.pendingAttachment.set(null);
    this.uploadProgress.set(0);
    this.attachmentError.set(null);
  }

  formatFileSize(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 1024) {
      return `${Math.max(0, Math.round(bytes))} B`;
    }
    if (bytes < 1024 * 1024) {
      return `${Math.round(bytes / 1024)} KB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  private resolveOutboundMediaType(file: File): OutboundMediaType | null {
    const mime = file.type.trim().toLowerCase();
    const name = file.name.trim().toLowerCase();

    if (mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/png') {
      return 'IMAGE';
    }
    if (mime === 'application/pdf') {
      return 'DOCUMENT';
    }
    if (mime === 'video/mp4' || mime === 'video/3gpp') {
      return 'VIDEO';
    }

    if (!mime || mime === 'application/octet-stream') {
      if (name.endsWith('.jpg') || name.endsWith('.jpeg') || name.endsWith('.png')) {
        return 'IMAGE';
      }
      if (name.endsWith('.pdf')) {
        return 'DOCUMENT';
      }
      if (name.endsWith('.mp4') || name.endsWith('.3gp') || name.endsWith('.3gpp')) {
        return 'VIDEO';
      }
    }
    return null;
  }

  private generateMediaIdempotencyKey(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return `inbox-media-${crypto.randomUUID()}`;
    }
    return `inbox-media-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  private sendMediaAttachment(
    conv: ConversationDto,
    attachment: PendingOutboundAttachment,
    caption: string,
  ): void {
    const requestConvId = conv.id;
    this.attachmentError.set(null);
    this.errorMessage.set(null);

    if (attachment.uploadedMediaAssetId) {
      this.dispatchUploadedMedia(
        conv,
        attachment.uploadedMediaAssetId,
        caption,
        attachment.idempotencyKey,
      );
      return;
    }

    this.mediaUploadSub?.unsubscribe();
    this.uploadingMedia.set(true);
    this.uploadProgress.set(0);

    this.mediaUploadSub = this.inboxService
      .uploadMediaWithProgress(attachment.file, attachment.mediaType)
      .subscribe({
        next: (event) => {
          if (this.isDestroyed || this.selectedConversation()?.id !== requestConvId) {
            return;
          }
          if (event.type === HttpEventType.UploadProgress) {
            const total = event.total ?? attachment.file.size;
            if (total > 0) {
              const pct = Math.min(100, Math.round((event.loaded / total) * 100));
              this.uploadProgress.set(pct);
            }
            return;
          }
          if (event.type === HttpEventType.Response) {
            this.uploadingMedia.set(false);
            this.uploadProgress.set(100);
            const assetId = event.body?.data?.mediaAsset?.id;
            if (!assetId) {
              this.attachmentError.set('Upload completed without a valid media asset ID.');
              return;
            }
            this.pendingAttachment.update((curr) =>
              curr ? { ...curr, uploadedMediaAssetId: assetId } : null,
            );
            this.dispatchUploadedMedia(conv, assetId, caption, attachment.idempotencyKey);
          }
        },
        error: (err) => {
          this.uploadingMedia.set(false);
          if (this.isDestroyed || this.selectedConversation()?.id !== requestConvId) {
            return;
          }
          this.attachmentError.set(this.extractHttpErrorMessage(err, 'Media upload failed.'));
        },
      });
  }

  private dispatchUploadedMedia(
    conv: ConversationDto,
    mediaAssetId: string,
    caption: string,
    idempotencyKey: string,
  ): void {
    const requestConvId = conv.id;
    this.mediaSendSub?.unsubscribe();
    this.sending.set(true);

    this.mediaSendSub = this.inboxService
      .sendMedia({
        contactId: conv.contactId,
        ...(conv.phoneNumberId ? { phoneNumberId: conv.phoneNumberId } : {}),
        mediaAssetId,
        ...(caption ? { caption } : {}),
        purpose: 'whatsapp_transactional',
        ...(this.replyTarget()?.id ? { replyToMessageId: this.replyTarget()!.id } : {}),
        idempotencyKey,
      })
      .subscribe({
        next: (res) => {
          this.sending.set(false);
          if (this.isDestroyed || this.selectedConversation()?.id !== requestConvId) {
            return;
          }
          this.textBody.set('');
          this.clearPendingAttachment();
          this.clearReplyTarget();
          this.clearTemplateHeaderImage();
          const patched = this.applyCachedStatusPatch(res.message);
          this.messages.set(this.mergeDeduplicatedMessages(this.messages(), [patched]));
          this.syncInboundImages();
          this.scrollToBottom();
        },
        error: (err) => {
          this.sending.set(false);
          if (this.isDestroyed || this.selectedConversation()?.id !== requestConvId) {
            return;
          }
          this.attachmentError.set(
            this.extractHttpErrorMessage(err, 'Failed to send media message.'),
          );
        },
      });
  }

  private extractHttpErrorMessage(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse) {
      const msg = err.error?.error?.message;
      if (typeof msg === 'string' && msg.trim().length > 0) {
        return msg.trim();
      }
      if (err.status === 401) {
        return 'Your session has expired. Please sign in again.';
      }
      if (err.status === 403) {
        return 'You do not have permission to send media in this workspace.';
      }
      if (err.status === 413) {
        return 'Selected file exceeds the maximum allowed upload size.';
      }
      if (err.status === 429) {
        return 'Upload rate limit exceeded. Please wait a moment and try again.';
      }
    }
    return fallback;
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
    if (details?.headerFormat !== 'IMAGE') {
      this.clearTemplateHeaderImage();
    }
    if (!details || details.carouselCards.length === 0) {
      this.clearAllCarouselCardImages();
    }
  }

  onTemplateHeaderImageSelected(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0] ?? null;
    if (input) input.value = '';
    if (!file) return;

    this.templateHeaderError.set(null);
    const resolvedType = this.resolveOutboundMediaType(file);
    if (resolvedType !== 'IMAGE') {
      this.templateHeaderError.set('Unsupported image format. Only JPG, JPEG, or PNG is allowed.');
      return;
    }
    if (file.size <= 0) {
      this.templateHeaderError.set('Selected image file is empty.');
      return;
    }
    if (file.size > OUTBOUND_MEDIA_MAX_BYTES.IMAGE) {
      this.templateHeaderError.set('Header image exceeds the maximum allowed size of 5 MB.');
      return;
    }

    const previewUrl = URL.createObjectURL(file);
    this.templateHeaderUploadSub?.unsubscribe();
    this.uploadingTemplateHeader.set(true);
    this.templateHeaderUploadSub = this.inboxService
      .uploadMediaWithProgress(file, 'IMAGE')
      .subscribe({
        next: (ev) => {
          if (ev.type !== HttpEventType.Response) return;
          this.uploadingTemplateHeader.set(false);
          const assetId = ev.body?.data?.mediaAsset?.id;
          if (!assetId) {
            URL.revokeObjectURL(previewUrl);
            this.templateHeaderError.set('Upload completed without a valid media asset ID.');
            return;
          }
          const prev = this.templateHeaderPreviewUrl();
          if (prev) URL.revokeObjectURL(prev);
          this.templateHeaderMediaAssetId.set(assetId);
          this.templateHeaderFilename.set(ev.body?.data?.mediaAsset?.originalFilename ?? file.name);
          this.templateHeaderPreviewUrl.set(previewUrl);
        },
        error: (err) => {
          this.uploadingTemplateHeader.set(false);
          URL.revokeObjectURL(previewUrl);
          this.templateHeaderError.set(
            this.extractHttpErrorMessage(err, 'Failed to upload template header image.'),
          );
        },
      });
  }

  clearTemplateHeaderImage(): void {
    this.templateHeaderUploadSub?.unsubscribe();
    this.templateHeaderUploadSub = null;
    this.uploadingTemplateHeader.set(false);
    const prev = this.templateHeaderPreviewUrl();
    if (prev) URL.revokeObjectURL(prev);
    this.templateHeaderMediaAssetId.set(null);
    this.templateHeaderFilename.set(null);
    this.templateHeaderPreviewUrl.set(null);
    this.templateHeaderError.set(null);
  }

  onCarouselCardImageSelected(cardIndex: number, event: Event): void {
    const input = event.target as HTMLInputElement | null;
    const file = input?.files?.[0] ?? null;
    if (input) input.value = '';
    if (!file) return;

    this.carouselCardErrors.update((prev) => {
      const next = { ...prev };
      delete next[cardIndex];
      return next;
    });

    const resolvedType = this.resolveOutboundMediaType(file);
    if (resolvedType !== 'IMAGE') {
      this.carouselCardErrors.update((prev) => ({
        ...prev,
        [cardIndex]: 'Unsupported image format. Only JPG, JPEG, or PNG is allowed.',
      }));
      return;
    }
    if (file.size <= 0) {
      this.carouselCardErrors.update((prev) => ({
        ...prev,
        [cardIndex]: 'Selected image file is empty.',
      }));
      return;
    }
    if (file.size > OUTBOUND_MEDIA_MAX_BYTES.IMAGE) {
      this.carouselCardErrors.update((prev) => ({
        ...prev,
        [cardIndex]: 'Card image exceeds the maximum allowed size of 5 MB.',
      }));
      return;
    }

    const previewUrl = URL.createObjectURL(file);
    this.carouselCardUploadSubs.get(cardIndex)?.unsubscribe();
    this.uploadingCarouselCardIndex.set(cardIndex);
    const sub = this.inboxService.uploadMediaWithProgress(file, 'IMAGE').subscribe({
      next: (ev) => {
        if (ev.type !== HttpEventType.Response) return;
        this.uploadingCarouselCardIndex.set(null);
        this.carouselCardUploadSubs.delete(cardIndex);
        const assetId = ev.body?.data?.mediaAsset?.id;
        if (!assetId) {
          URL.revokeObjectURL(previewUrl);
          this.carouselCardErrors.update((prev) => ({
            ...prev,
            [cardIndex]: 'Upload completed without a valid media asset ID.',
          }));
          return;
        }
        const prevEntry = this.carouselCardMedia()[cardIndex];
        if (prevEntry?.previewUrl) URL.revokeObjectURL(prevEntry.previewUrl);
        this.carouselCardMedia.update((prev) => ({
          ...prev,
          [cardIndex]: {
            assetId,
            filename: ev.body?.data?.mediaAsset?.originalFilename ?? file.name,
            previewUrl,
          },
        }));
      },
      error: (err) => {
        this.uploadingCarouselCardIndex.set(null);
        this.carouselCardUploadSubs.delete(cardIndex);
        URL.revokeObjectURL(previewUrl);
        this.carouselCardErrors.update((prev) => ({
          ...prev,
          [cardIndex]: this.extractHttpErrorMessage(err, 'Failed to upload card image.'),
        }));
      },
    });
    this.carouselCardUploadSubs.set(cardIndex, sub);
  }

  clearCarouselCardImage(cardIndex: number): void {
    this.carouselCardUploadSubs.get(cardIndex)?.unsubscribe();
    this.carouselCardUploadSubs.delete(cardIndex);
    if (this.uploadingCarouselCardIndex() === cardIndex) {
      this.uploadingCarouselCardIndex.set(null);
    }
    const prevEntry = this.carouselCardMedia()[cardIndex];
    if (prevEntry?.previewUrl) URL.revokeObjectURL(prevEntry.previewUrl);
    this.carouselCardMedia.update((prev) => {
      const next = { ...prev };
      delete next[cardIndex];
      return next;
    });
    this.carouselCardErrors.update((prev) => {
      const next = { ...prev };
      delete next[cardIndex];
      return next;
    });
  }

  clearAllCarouselCardImages(): void {
    for (const sub of this.carouselCardUploadSubs.values()) {
      sub.unsubscribe();
    }
    this.carouselCardUploadSubs.clear();
    this.uploadingCarouselCardIndex.set(null);
    for (const entry of Object.values(this.carouselCardMedia())) {
      if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
    }
    this.carouselCardMedia.set({});
    this.carouselCardErrors.set({});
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
    const headerMediaAssetId =
      details?.headerFormat === 'IMAGE'
        ? (this.templateHeaderMediaAssetId() ?? undefined)
        : undefined;
    const carouselImageCards =
      details?.carouselCards.filter((c) => c.headerFormat === 'IMAGE') ?? [];
    const carouselCardMediaAssetIds =
      carouselImageCards.length > 0
        ? carouselImageCards
            .map((c) => this.carouselCardMedia()[c.cardIndex]?.assetId)
            .filter((id): id is string => Boolean(id))
        : undefined;

    this.sending.set(true);
    this.errorMessage.set(null);
    this.inboxService
      .sendTemplate({
        contactId: conv.contactId,
        phoneNumberId: conv.phoneNumberId,
        templateId,
        ...(headerMediaAssetId ? { headerMediaAssetId } : {}),
        ...(carouselCardMediaAssetIds && carouselCardMediaAssetIds.length > 0
          ? { carouselCardMediaAssetIds }
          : {}),
        ...(this.replyTarget()?.id ? { replyToMessageId: this.replyTarget()!.id } : {}),
        ...(components ? { components } : {}),
      })
      .subscribe({
        next: (res) => {
          this.sending.set(false);
          if (headerMediaAssetId) {
            this.clearTemplateHeaderImage();
          }
          if (carouselCardMediaAssetIds && carouselCardMediaAssetIds.length > 0) {
            this.clearAllCarouselCardImages();
          }
          this.clearReplyTarget();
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
          this.syncInboundImages();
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
          ...(typeof payload['mediaAssetId'] === 'string' || payload['mediaAssetId'] === null
            ? { mediaAssetId: payload['mediaAssetId'] }
            : {}),
          ...(typeof payload['caption'] === 'string' || payload['caption'] === null
            ? { caption: payload['caption'] }
            : {}),
        };

        const prevPatch = this.statusPatchCache.get(messageId);
        if (
          !prevPatch?.status ||
          prevPatch.status === status ||
          canAdvanceMessageStatus(prevPatch.status, status)
        ) {
          this.statusPatchCache.set(messageId, { ...prevPatch, ...patch });
        } else if (patch.mediaAssetId !== undefined || patch.caption !== undefined) {
          this.statusPatchCache.set(messageId, {
            ...prevPatch,
            ...(patch.mediaAssetId !== undefined ? { mediaAssetId: patch.mediaAssetId } : {}),
            ...(patch.caption !== undefined ? { caption: patch.caption } : {}),
          });
        }

        this.messages.update((items) =>
          items.map((m) => (m.id === messageId ? this.mergeMessageWithPatch(m, patch) : m)),
        );
        this.syncInboundImages();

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
        if (event.eventType === 'conversation.assigned' && !this.canReadAllConversations()) {
          if (patch.assignedUserId !== this.currentUserId()) {
            this.conversations.update((items) => items.filter((c) => c.id !== convId));
            if (this.selectedConversation()?.id === convId) {
              this.realtime.unsubscribeConversation(convId);
              this.selectedConversation.set(null);
              this.messages.set([]);
            }
            return;
          }
          if (!this.conversations().some((c) => c.id === convId)) {
            this.loadConversations();
            return;
          }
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
    const mergedMediaAssetId =
      patch.mediaAssetId !== undefined
        ? patch.mediaAssetId !== null || msg.mediaAssetId === undefined
          ? patch.mediaAssetId
          : msg.mediaAssetId
        : msg.mediaAssetId;
    const mergedCaption = patch.caption !== undefined ? patch.caption : msg.caption;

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
        mediaAssetId: mergedMediaAssetId,
        caption: mergedCaption,
      };
    }
    if (!canAdvanceMessageStatus(msg.status, patch.status)) {
      if (mergedMediaAssetId !== msg.mediaAssetId || mergedCaption !== msg.caption) {
        return {
          ...msg,
          mediaAssetId: mergedMediaAssetId,
          caption: mergedCaption,
        };
      }
      return msg;
    }
    return {
      ...msg,
      ...patch,
      mediaAssetId: mergedMediaAssetId,
      caption: mergedCaption,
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

  private syncInboundImages(): void {
    const activeConvId = this.selectedConversation()?.id;
    if (!activeConvId || this.isDestroyed) return;
    const currentMap = this.mediaStateMap();
    for (const msg of this.messages()) {
      if (
        (msg.type === 'IMAGE' || msg.type === 'VIDEO') &&
        msg.mediaAssetId &&
        !currentMap[msg.mediaAssetId]
      ) {
        this.loadImageMedia(msg.mediaAssetId, activeConvId);
      }
    }
  }

  private loadImageMedia(mediaAssetId: string, requestConvId: string): void {
    if (this.activeMediaSubs.has(mediaAssetId)) {
      return;
    }
    this.mediaStateMap.update((prev) => ({
      ...prev,
      [mediaAssetId]: { status: 'loading', objectUrl: null, errorMessage: null },
    }));

    const sub = this.inboxService.getMediaContentBlob(mediaAssetId).subscribe({
      next: (blob) => {
        this.activeMediaSubs.delete(mediaAssetId);
        if (this.isDestroyed || this.selectedConversation()?.id !== requestConvId) {
          return;
        }
        const objectUrl = URL.createObjectURL(blob);
        this.loadedImageBlobs.set(mediaAssetId, blob);
        this.mediaStateMap.update((prev) => ({
          ...prev,
          [mediaAssetId]: { status: 'ready', objectUrl, errorMessage: null },
        }));
      },
      error: (err) => {
        this.activeMediaSubs.delete(mediaAssetId);
        if (this.isDestroyed || this.selectedConversation()?.id !== requestConvId) {
          return;
        }
        const setError = (friendly: string) => {
          if (this.isDestroyed || this.selectedConversation()?.id !== requestConvId) {
            return;
          }
          this.mediaStateMap.update((prev) => ({
            ...prev,
            [mediaAssetId]: { status: 'error', objectUrl: null, errorMessage: friendly },
          }));
        };
        if (
          err instanceof HttpErrorResponse &&
          err.error instanceof Blob &&
          err.error.type.includes('json')
        ) {
          void this.resolveMediaErrorMessage(err).then(setError);
        } else {
          setError(
            this.mapMediaErrorCode(
              err instanceof HttpErrorResponse ? err.error?.error?.code : undefined,
              err instanceof HttpErrorResponse ? err.status : undefined,
            ),
          );
        }
      },
    });
    this.activeMediaSubs.set(mediaAssetId, sub);
  }

  openImagePreview(mediaAssetId: string, caption: string | null): void {
    const blob = this.loadedImageBlobs.get(mediaAssetId);
    const existing = this.mediaStateMap()[mediaAssetId];
    if (!existing || existing.status !== 'ready' || !existing.objectUrl) {
      return;
    }
    this.closeImagePreview();
    const previewUrl = blob ? URL.createObjectURL(blob) : existing.objectUrl;
    this.activeImagePreview.set({ mediaAssetId, objectUrl: previewUrl, caption });
  }

  closeImagePreview(): void {
    const current = this.activeImagePreview();
    if (!current) return;
    const bubbleUrl = this.mediaStateMap()[current.mediaAssetId]?.objectUrl;
    if (current.objectUrl && current.objectUrl !== bubbleUrl) {
      URL.revokeObjectURL(current.objectUrl);
    }
    this.activeImagePreview.set(null);
  }

  downloadDocument(msg: MessageDto): void {
    const mediaAssetId = msg.mediaAssetId;
    const requestConvId = this.selectedConversation()?.id;
    if (!mediaAssetId || !requestConvId || this.pdfLoadingId() === msg.id) {
      return;
    }

    this.pdfDownloadSub?.unsubscribe();
    this.pdfLoadingId.set(msg.id);
    this.pdfErrors.update((prev) => {
      const next = { ...prev };
      delete next[msg.id];
      return next;
    });

    this.pdfDownloadSub = this.inboxService.getMediaContentBlob(mediaAssetId).subscribe({
      next: (blob) => {
        this.pdfLoadingId.set(null);
        if (this.isDestroyed || this.selectedConversation()?.id !== requestConvId) {
          return;
        }
        const blobUrl = URL.createObjectURL(blob);
        try {
          if (typeof document !== 'undefined') {
            const anchor = document.createElement('a');
            anchor.href = blobUrl;
            anchor.download = this.documentFilename(msg);
            anchor.rel = 'noopener';
            document.body.appendChild(anchor);
            anchor.click();
            document.body.removeChild(anchor);
          }
        } finally {
          URL.revokeObjectURL(blobUrl);
        }
      },
      error: (err) => {
        this.pdfLoadingId.set(null);
        if (this.isDestroyed || this.selectedConversation()?.id !== requestConvId) {
          return;
        }
        const setError = (friendly: string) => {
          if (this.isDestroyed || this.selectedConversation()?.id !== requestConvId) {
            return;
          }
          this.pdfErrors.update((prev) => ({ ...prev, [msg.id]: friendly }));
        };
        if (
          err instanceof HttpErrorResponse &&
          err.error instanceof Blob &&
          err.error.type.includes('json')
        ) {
          void this.resolveMediaErrorMessage(err).then(setError);
        } else {
          setError(
            this.mapMediaErrorCode(
              err instanceof HttpErrorResponse ? err.error?.error?.code : undefined,
              err instanceof HttpErrorResponse ? err.status : undefined,
            ),
          );
        }
      },
    });
  }

  messageCaption(msg: MessageDto): string | null {
    if (typeof msg.caption === 'string' && msg.caption.trim().length > 0) {
      return msg.caption.trim();
    }
    if (typeof msg.payload?.['caption'] === 'string' && msg.payload['caption'].trim().length > 0) {
      return msg.payload['caption'].trim();
    }
    const key = msg.type.toLowerCase();
    const nested = msg.payload?.[key] as Record<string, unknown> | undefined;
    if (nested && typeof nested['caption'] === 'string' && nested['caption'].trim().length > 0) {
      return nested['caption'].trim();
    }
    return null;
  }

  documentFilename(msg: MessageDto): string {
    const direct = msg.payload?.['originalFilename'];
    if (typeof direct === 'string' && direct.trim().length > 0) {
      return direct.trim();
    }
    const docObj = msg.payload?.['document'] as Record<string, unknown> | undefined;
    if (docObj && typeof docObj['filename'] === 'string' && docObj['filename'].trim().length > 0) {
      return docObj['filename'].trim();
    }
    return 'Document.pdf';
  }

  videoFilename(msg: MessageDto): string {
    const direct = msg.payload?.['originalFilename'];
    if (typeof direct === 'string' && direct.trim().length > 0) {
      return direct.trim();
    }
    const vidObj = msg.payload?.['video'] as Record<string, unknown> | undefined;
    if (vidObj && typeof vidObj['filename'] === 'string' && vidObj['filename'].trim().length > 0) {
      return vidObj['filename'].trim();
    }
    return 'Video attachment';
  }

  documentFileSizeLabel(msg: MessageDto): string | null {
    const size = msg.payload?.['fileSize'];
    if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) {
      return null;
    }
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  }

  private async resolveMediaErrorMessage(err: HttpErrorResponse): Promise<string> {
    let code: string | undefined = err.error?.error?.code;
    if (!code && err.error instanceof Blob && err.error.type.includes('json')) {
      try {
        const parsed = JSON.parse(await err.error.text()) as { error?: { code?: string } };
        code = parsed?.error?.code;
      } catch {
        // Ignore malformed JSON error blob
      }
    }
    return this.mapMediaErrorCode(code, err.status);
  }

  private mapMediaErrorCode(code?: string, status?: number): string {
    if (code === 'MEDIA_SCAN_PENDING' || code === 'SCAN_PENDING') {
      return 'Security scan is in progress. Please check again shortly.';
    }
    if (code === 'MEDIA_SCAN_REQUIRED') {
      return 'Security scan is required before this file can be viewed.';
    }
    if (code === 'MEDIA_BLOCKED') {
      return 'This file was blocked by security scanning.';
    }
    if (code === 'MEDIA_NOT_READY') {
      return 'Media is still being prepared. Please try again shortly.';
    }
    if (status === 404) {
      return 'Media file is no longer available.';
    }
    if (status === 416) {
      return 'Unable to read requested file range.';
    }
    return 'Unable to load media. Please try again.';
  }

  startReplyTo(msg: MessageDto): void {
    if (!msg.metaMessageId) {
      return;
    }
    this.replyTarget.set(msg);
  }

  clearReplyTarget(): void {
    this.replyTarget.set(null);
  }

  replyTargetSenderName(msg: MessageDto): string {
    if (msg.direction === 'OUTBOUND') {
      return 'You';
    }
    return msg.contactName?.trim() || msg.contactPhoneE164 || 'Customer';
  }

  replyTargetPreviewText(msg: MessageDto): string {
    if (msg.type === 'TEXT') {
      return this.renderMessageText(msg);
    }
    if (msg.type === 'IMAGE') {
      return this.messageCaption(msg) ? `Photo: ${this.messageCaption(msg)}` : 'Photo';
    }
    if (msg.type === 'DOCUMENT') {
      return `PDF: ${this.documentFilename(msg)}`;
    }
    if (msg.type === 'VIDEO') {
      return this.messageCaption(msg) ? `Video: ${this.messageCaption(msg)}` : 'Video';
    }
    if (msg.type === 'AUDIO') {
      return 'Audio message';
    }
    if (msg.type === 'TEMPLATE') {
      return `[Template] ${msg.templateName ?? 'Template message'}`;
    }
    return `[${msg.type}]`;
  }

  quotedPreviewLabel(quoted: QuotedMessagePreviewDto): string {
    if (quoted.textPreview && quoted.textPreview.trim().length > 0) {
      if (quoted.type === 'IMAGE') return `Photo: ${quoted.textPreview}`;
      if (quoted.type === 'VIDEO') return `Video: ${quoted.textPreview}`;
      if (quoted.type === 'DOCUMENT') return `PDF: ${quoted.textPreview}`;
      return quoted.textPreview;
    }
    switch (quoted.type) {
      case 'IMAGE':
        return 'Photo';
      case 'DOCUMENT':
        return 'PDF Document';
      case 'VIDEO':
        return 'Video';
      case 'AUDIO':
        return 'Audio message';
      case 'TEMPLATE':
        return 'Template message';
      default:
        return `[${quoted.type}]`;
    }
  }

  scrollToQuotedMessage(messageId: string): void {
    if (this.highlightTimer) {
      clearTimeout(this.highlightTimer);
      this.highlightTimer = null;
    }
    this.highlightedMessageId.set(messageId);
    const container = this.threadScroll()?.nativeElement;
    const targetEl = container?.querySelector(`[data-message-id="${messageId}"]`) as
      HTMLElement | null | undefined;
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    this.highlightTimer = setTimeout(() => {
      this.highlightedMessageId.set(null);
      this.highlightTimer = null;
    }, 2000);
  }

  private clearMediaResources(): void {
    this.clearReplyTarget();
    if (this.highlightTimer) {
      clearTimeout(this.highlightTimer);
      this.highlightTimer = null;
    }
    this.highlightedMessageId.set(null);
    this.mediaUploadSub?.unsubscribe();
    this.mediaUploadSub = null;
    this.mediaSendSub?.unsubscribe();
    this.mediaSendSub = null;
    this.uploadingMedia.set(false);
    this.sending.set(false);
    this.clearPendingAttachment();
    this.clearTemplateHeaderImage();
    this.clearAllCarouselCardImages();
    for (const sub of this.activeMediaSubs.values()) {
      sub.unsubscribe();
    }
    this.activeMediaSubs.clear();
    this.pdfDownloadSub?.unsubscribe();
    this.pdfDownloadSub = null;
    this.pdfLoadingId.set(null);
    this.pdfErrors.set({});
    this.closeImagePreview();
    for (const entry of Object.values(this.mediaStateMap())) {
      if (entry.objectUrl) {
        URL.revokeObjectURL(entry.objectUrl);
      }
    }
    this.loadedImageBlobs.clear();
    this.mediaStateMap.set({});
  }
}
