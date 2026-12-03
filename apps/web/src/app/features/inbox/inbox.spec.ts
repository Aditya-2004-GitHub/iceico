import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Subject } from 'rxjs';
import { vi } from 'vitest';
import type {
  ConversationDto,
  MessageDto,
  RealtimeEventEnvelope,
} from '@whatsapp-saas/shared-types';
import { environment } from '../../../environments/environment';
import { AuthService } from '../../core/services/auth.service';
import { InboxComponent } from './inbox.component';
import { InboxRealtimeService, type SocketConnectionState } from './inbox-realtime.service';

describe('Phase 9: Shared Inbox Component', () => {
  let httpMock: HttpTestingController;
  let events$: Subject<RealtimeEventEnvelope>;
  let reconnected$: Subject<void>;
  let mockRealtime: Partial<InboxRealtimeService>;

  const sampleConv: ConversationDto = {
    id: 'conv-1',
    tenantId: 'tenant-1',
    phoneNumberId: 'pn-1',
    displayPhoneNumber: '+91 98000 00001',
    contactId: 'contact-1',
    contactName: 'Riya Patel',
    contactPhoneE164: '+919876543210',
    contactEmail: 'riya@example.com',
    contactConsentStatus: 'OPTED_IN',
    status: 'OPEN',
    assignedUserId: null,
    assignedUserName: null,
    assignedUserEmail: null,
    unreadCount: 1,
    lastMessagePreview: 'Hi there',
    lastMessageAt: '2026-12-03T10:00:00.000Z',
    closedAt: null,
    createdAt: '2026-12-03T09:50:00.000Z',
    updatedAt: '2026-12-03T10:00:00.000Z',
  };

  const sampleMsg: MessageDto = {
    id: 'msg-1',
    conversationId: 'conv-1',
    wabaId: 'waba-1',
    phoneNumberId: 'pn-1',
    contactId: 'contact-1',
    contactName: 'Riya Patel',
    contactPhoneE164: '+919876543210',
    direction: 'INBOUND',
    type: 'TEXT',
    status: 'DELIVERED',
    purpose: 'whatsapp_inbound',
    templateId: null,
    templateName: null,
    templateLanguage: null,
    metaMessageId: 'wamid.1',
    idempotencyKey: null,
    failureCode: null,
    failureMessage: null,
    attemptCount: 0,
    payload: { text: { body: 'Hi there' } },
    sentAt: null,
    deliveredAt: '2026-12-03T10:00:00.000Z',
    readAt: null,
    failedAt: null,
    cancelledAt: null,
    createdAt: '2026-12-03T10:00:00.000Z',
    updatedAt: '2026-12-03T10:00:00.000Z',
  };

  beforeEach(async () => {
    events$ = new Subject<RealtimeEventEnvelope>();
    reconnected$ = new Subject<void>();
    mockRealtime = {
      connectionState: signal<SocketConnectionState>('connected'),
      events$,
      reconnected$,
      connect: vi.fn(),
      disconnect: vi.fn(),
      subscribeConversation: vi.fn(),
      unsubscribeConversation: vi.fn(),
    };

    await TestBed.configureTestingModule({
      imports: [InboxComponent],
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: InboxRealtimeService, useValue: mockRealtime },
      ],
    }).compileComponents();

    httpMock = TestBed.inject(HttpTestingController);
    const auth = TestBed.inject(AuthService);
    auth.user.set({
      id: 'user-1',
      email: 'owner@acme-dev.local',
      name: 'Acme Owner',
      status: 'ACTIVE',
      isPlatformAdmin: false,
    });
  });

  afterEach(() => {
    httpMock.verify();
  });

  function flushInitialLoad() {
    httpMock
      .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations`)
      .flush({
        success: true,
        data: {
          items: [sampleConv],
          nextCursor: null,
          hasMore: false,
          unreadConversations: 1,
        },
      });
    httpMock
      .expectOne(`${environment.apiBaseUrl}/conversations/members`)
      .flush({ success: true, data: { members: [] } });
    httpMock
      .expectOne((r) => r.url === `${environment.apiBaseUrl}/templates`)
      .flush({ success: true, data: { items: [], nextCursor: null, hasMore: false } });
  }

  it('loads conversations, deduplicates realtime messages, updates status, and resyncs on reconnect', () => {
    const fixture = TestBed.createComponent(InboxComponent);
    fixture.detectChanges();
    flushInitialLoad();
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('Riya Patel');
    expect(fixture.nativeElement.textContent).toContain('Hi there');

    const comp = fixture.componentInstance;
    comp.selectConversation(sampleConv);
    httpMock
      .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
      .flush({ success: true, data: { items: [sampleMsg], nextCursor: null, hasMore: false } });
    httpMock
      .expectOne(`${environment.apiBaseUrl}/conversations/conv-1/read`)
      .flush({ success: true, data: { conversation: { ...sampleConv, unreadCount: 0 } } });

    expect(mockRealtime.subscribeConversation).toHaveBeenCalledWith('conv-1');
    expect(comp.messages()).toHaveLength(1);

    // Duplicate message.created with same ID as sampleMsg must not duplicate
    events$.next({
      eventId: 'evt-1',
      eventType: 'message.created',
      tenantId: 'tenant-1',
      aggregateId: 'msg-1',
      occurredAt: '2026-12-03T10:00:01.000Z',
      payload: { conversationId: 'conv-1', message: sampleMsg },
    });
    expect(comp.messages()).toHaveLength(1);

    // New outbound message + status update
    const outMsg: MessageDto = {
      ...sampleMsg,
      id: 'msg-2',
      direction: 'OUTBOUND',
      status: 'SENT',
      payload: { body: 'Hello Riya!' },
      createdAt: '2026-12-03T10:01:00.000Z',
    };
    events$.next({
      eventId: 'evt-2',
      eventType: 'message.created',
      tenantId: 'tenant-1',
      aggregateId: 'msg-2',
      occurredAt: '2026-12-03T10:01:00.000Z',
      payload: { conversationId: 'conv-1', message: outMsg },
    });
    expect(comp.messages()).toHaveLength(2);

    events$.next({
      eventId: 'evt-3',
      eventType: 'message.status.updated',
      tenantId: 'tenant-1',
      aggregateId: 'msg-2',
      occurredAt: '2026-12-03T10:01:05.000Z',
      payload: { conversationId: 'conv-1', messageId: 'msg-2', status: 'READ' },
    });
    expect(comp.messages().find((m) => m.id === 'msg-2')?.status).toBe('READ');

    // Reconnection triggers authoritative REST resync
    reconnected$.next();
    httpMock
      .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations`)
      .flush({
        success: true,
        data: {
          items: [{ ...sampleConv, unreadCount: 0 }],
          nextCursor: null,
          hasMore: false,
          unreadConversations: 0,
        },
      });
    httpMock
      .expectOne(`${environment.apiBaseUrl}/conversations/conv-1`)
      .flush({ success: true, data: { conversation: { ...sampleConv, unreadCount: 0 } } });
    httpMock
      .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
      .flush({
        success: true,
        data: {
          items: [sampleMsg, { ...outMsg, status: 'READ' }],
          nextCursor: null,
          hasMore: false,
        },
      });
  });
});
