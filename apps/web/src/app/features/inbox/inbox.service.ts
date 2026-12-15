import { HttpClient, type HttpEvent, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { map, Observable } from 'rxjs';
import type {
  ConversationDto,
  ConversationStatusDto,
  CursorPaginatedResultDto,
  InboxMemberDto,
  MessageDto,
  MessageTemplateDto,
} from '@whatsapp-saas/shared-types';
import { environment } from '../../../environments/environment';

interface ApiSuccessEnvelope<T> {
  success: true;
  data: T;
}

export interface ListConversationsParams {
  search?: string;
  status?: 'ALL' | ConversationStatusDto;
  assignment?: 'all' | 'mine' | 'unassigned' | 'assigned';
  unreadOnly?: boolean;
  cursor?: string | null;
  limit?: number;
}

export interface InboxMediaAssetDto {
  id: string;
  mediaType: 'IMAGE' | 'DOCUMENT' | 'VIDEO';
  origin: 'USER_UPLOAD' | 'META_INBOUND';
  mimeType: string;
  originalFilename: string | null;
  fileSize: number;
  checksumSha256: string;
  processingStatus: 'PENDING' | 'READY' | 'FAILED';
  scanStatus: 'PENDING' | 'CLEAN' | 'INFECTED' | 'SKIPPED';
  createdAt: string;
}

@Injectable({ providedIn: 'root' })
export class InboxService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiBaseUrl}/conversations`;

  listConversations(
    params: ListConversationsParams = {},
  ): Observable<CursorPaginatedResultDto<ConversationDto> & { unreadConversations: number }> {
    let httpParams = new HttpParams();
    if (params.search) httpParams = httpParams.set('search', params.search);
    if (params.status) httpParams = httpParams.set('status', params.status);
    if (params.assignment) httpParams = httpParams.set('assignment', params.assignment);
    if (params.unreadOnly) httpParams = httpParams.set('unreadOnly', 'true');
    if (params.cursor) httpParams = httpParams.set('cursor', params.cursor);
    if (params.limit) httpParams = httpParams.set('limit', String(params.limit));

    return this.http
      .get<
        ApiSuccessEnvelope<
          CursorPaginatedResultDto<ConversationDto> & { unreadConversations: number }
        >
      >(this.base, { params: httpParams })
      .pipe(map((r) => r.data));
  }

  listMembers(): Observable<InboxMemberDto[]> {
    return this.http
      .get<ApiSuccessEnvelope<{ members: InboxMemberDto[] }>>(`${this.base}/members`)
      .pipe(map((r) => r.data.members));
  }

  getConversation(conversationId: string): Observable<ConversationDto> {
    return this.http
      .get<ApiSuccessEnvelope<{ conversation: ConversationDto }>>(`${this.base}/${conversationId}`)
      .pipe(map((r) => r.data.conversation));
  }

  listMessages(
    conversationId: string,
    cursor?: string | null,
    limit = 50,
  ): Observable<CursorPaginatedResultDto<MessageDto>> {
    let httpParams = new HttpParams().set('limit', String(limit));
    if (cursor) httpParams = httpParams.set('cursor', cursor);

    return this.http
      .get<ApiSuccessEnvelope<CursorPaginatedResultDto<MessageDto>>>(
        `${this.base}/${conversationId}/messages`,
        { params: httpParams },
      )
      .pipe(map((r) => r.data));
  }

  assignConversation(
    conversationId: string,
    assignedUserId: string | null,
  ): Observable<ConversationDto> {
    return this.http
      .patch<ApiSuccessEnvelope<{ conversation: ConversationDto }>>(
        `${this.base}/${conversationId}/assignment`,
        { assignedUserId },
      )
      .pipe(map((r) => r.data.conversation));
  }

  updateStatus(conversationId: string, status: ConversationStatusDto): Observable<ConversationDto> {
    return this.http
      .patch<ApiSuccessEnvelope<{ conversation: ConversationDto }>>(
        `${this.base}/${conversationId}/status`,
        { status },
      )
      .pipe(map((r) => r.data.conversation));
  }

  markRead(conversationId: string): Observable<ConversationDto> {
    return this.http
      .post<ApiSuccessEnvelope<{ conversation: ConversationDto }>>(
        `${this.base}/${conversationId}/read`,
        {},
      )
      .pipe(map((r) => r.data.conversation));
  }

  sendText(payload: {
    contactId: string;
    phoneNumberId: string;
    body: string;
    purpose?: string;
    replyToMessageId?: string;
    idempotencyKey?: string;
  }): Observable<{ message: MessageDto; idempotent: boolean; dispatched: boolean }> {
    return this.http
      .post<ApiSuccessEnvelope<{ message: MessageDto; idempotent: boolean; dispatched: boolean }>>(
        `${environment.apiBaseUrl}/messages/text`,
        payload,
      )
      .pipe(map((r) => r.data));
  }

  sendTemplate(payload: {
    contactId: string;
    phoneNumberId: string;
    templateId: string;
    headerMediaAssetId?: string;
    carouselCardMediaAssetIds?: string[];
    components?: Array<Record<string, unknown>>;
    purpose?: string;
    replyToMessageId?: string;
    idempotencyKey?: string;
  }): Observable<{ message: MessageDto; idempotent: boolean; dispatched: boolean }> {
    return this.http
      .post<ApiSuccessEnvelope<{ message: MessageDto; idempotent: boolean; dispatched: boolean }>>(
        `${environment.apiBaseUrl}/messages/template`,
        payload,
      )
      .pipe(map((r) => r.data));
  }

  listApprovedTemplates(): Observable<MessageTemplateDto[]> {
    return this.http
      .get<ApiSuccessEnvelope<CursorPaginatedResultDto<MessageTemplateDto>>>(
        `${environment.apiBaseUrl}/templates`,
        { params: { status: 'APPROVED', limit: '100' } },
      )
      .pipe(map((r) => r.data.items));
  }

  uploadMediaWithProgress(
    file: File,
    mediaType: 'IMAGE' | 'DOCUMENT' | 'VIDEO',
  ): Observable<HttpEvent<ApiSuccessEnvelope<{ mediaAsset: InboxMediaAssetDto }>>> {
    const formData = new FormData();
    formData.append('mediaType', mediaType);
    formData.append('file', file, file.name);
    return this.http.post<ApiSuccessEnvelope<{ mediaAsset: InboxMediaAssetDto }>>(
      `${environment.apiBaseUrl}/media/upload`,
      formData,
      {
        reportProgress: true,
        observe: 'events',
      },
    );
  }

  sendMedia(payload: {
    contactId: string;
    phoneNumberId?: string;
    mediaAssetId: string;
    caption?: string;
    purpose?: 'whatsapp_marketing' | 'whatsapp_transactional' | 'whatsapp_utility';
    replyToMessageId?: string;
    idempotencyKey?: string;
  }): Observable<{ message: MessageDto; idempotent: boolean; dispatched: boolean }> {
    return this.http
      .post<ApiSuccessEnvelope<{ message: MessageDto; idempotent: boolean; dispatched: boolean }>>(
        `${environment.apiBaseUrl}/messages/media`,
        payload,
      )
      .pipe(map((r) => r.data));
  }

  getMediaMetadata(mediaId: string): Observable<InboxMediaAssetDto> {
    return this.http
      .get<ApiSuccessEnvelope<{ mediaAsset: InboxMediaAssetDto }>>(
        `${environment.apiBaseUrl}/media/${encodeURIComponent(mediaId)}`,
      )
      .pipe(map((r) => r.data.mediaAsset));
  }

  getMediaContentBlob(mediaId: string): Observable<Blob> {
    return this.http.get(`${environment.apiBaseUrl}/media/${encodeURIComponent(mediaId)}/content`, {
      responseType: 'blob',
    });
  }
}
