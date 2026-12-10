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

  it('handles QUEUED -> PROCESSING -> SENT -> DELIVERED -> READ, FAILED, UNKNOWN, early events, and no regression', () => {
    const fixture = TestBed.createComponent(InboxComponent);
    fixture.detectChanges();
    flushInitialLoad();
    fixture.detectChanges();

    const comp = fixture.componentInstance;
    comp.selectConversation(sampleConv);
    httpMock
      .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
      .flush({ success: true, data: { items: [sampleMsg], nextCursor: null, hasMore: false } });
    httpMock
      .expectOne(`${environment.apiBaseUrl}/conversations/conv-1/read`)
      .flush({ success: true, data: { conversation: { ...sampleConv, unreadCount: 0 } } });
    fixture.detectChanges();

    // Early status update arrives before sendReply HTTP response resolves
    events$.next({
      eventId: 'evt-early-1',
      eventType: 'message.status.updated',
      tenantId: 'tenant-1',
      aggregateId: 'msg-early',
      occurredAt: '2026-12-03T10:02:00.000Z',
      payload: {
        conversationId: 'conv-1',
        messageId: 'msg-early',
        status: 'SENT',
        sentAt: '2026-12-03T10:02:00.000Z',
      },
    });

    comp.textBody.set('Hello early');
    comp.sendReply();
    const sendReq = httpMock.expectOne(`${environment.apiBaseUrl}/messages/text`);
    sendReq.flush({
      success: true,
      data: {
        message: {
          ...sampleMsg,
          id: 'msg-early',
          direction: 'OUTBOUND',
          status: 'QUEUED',
          payload: { body: 'Hello early' },
          createdAt: '2026-12-03T10:01:59.000Z',
        },
      },
    });
    fixture.detectChanges();

    // Cached SENT status must win over stale QUEUED API response
    expect(comp.messages().find((m) => m.id === 'msg-early')?.status).toBe('SENT');
    expect(fixture.nativeElement.textContent).toContain('Sent');

    // DELIVERED -> READ progression
    events$.next({
      eventId: 'evt-del',
      eventType: 'message.status.updated',
      tenantId: 'tenant-1',
      aggregateId: 'msg-early',
      occurredAt: '2026-12-03T10:02:05.000Z',
      payload: { conversationId: 'conv-1', messageId: 'msg-early', status: 'DELIVERED' },
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Delivered');

    events$.next({
      eventId: 'evt-read',
      eventType: 'message.status.updated',
      tenantId: 'tenant-1',
      aggregateId: 'msg-early',
      occurredAt: '2026-12-03T10:02:10.000Z',
      payload: { conversationId: 'conv-1', messageId: 'msg-early', status: 'READ' },
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Read');

    // Regression attempt (READ -> SENT) must be ignored
    events$.next({
      eventId: 'evt-regress',
      eventType: 'message.status.updated',
      tenantId: 'tenant-1',
      aggregateId: 'msg-early',
      occurredAt: '2026-12-03T10:02:11.000Z',
      payload: { conversationId: 'conv-1', messageId: 'msg-early', status: 'SENT' },
    });
    expect(comp.messages().find((m) => m.id === 'msg-early')?.status).toBe('READ');

    // FAILED and UNKNOWN messages
    const failMsg: MessageDto = {
      ...sampleMsg,
      id: 'msg-fail',
      direction: 'OUTBOUND',
      status: 'QUEUED',
      payload: { body: 'Fail test' },
      createdAt: '2026-12-03T10:03:00.000Z',
    };
    events$.next({
      eventId: 'evt-fail-created',
      eventType: 'message.created',
      tenantId: 'tenant-1',
      aggregateId: 'msg-fail',
      occurredAt: '2026-12-03T10:03:00.000Z',
      payload: { conversationId: 'conv-1', message: failMsg },
    });
    events$.next({
      eventId: 'evt-fail-status',
      eventType: 'message.status.updated',
      tenantId: 'tenant-1',
      aggregateId: 'msg-fail',
      occurredAt: '2026-12-03T10:03:02.000Z',
      payload: {
        conversationId: 'conv-1',
        messageId: 'msg-fail',
        status: 'FAILED',
        failureCode: '131047',
        failureMessage: 'Re-engagement message window expired',
      },
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Failed');
    expect(fixture.nativeElement.textContent).toContain('Re-engagement message window expired');

    const unknownMsg: MessageDto = {
      ...sampleMsg,
      id: 'msg-unknown',
      direction: 'OUTBOUND',
      status: 'QUEUED',
      payload: { body: 'Unknown test' },
      createdAt: '2026-12-03T10:04:00.000Z',
    };
    events$.next({
      eventId: 'evt-unk-created',
      eventType: 'message.created',
      tenantId: 'tenant-1',
      aggregateId: 'msg-unknown',
      occurredAt: '2026-12-03T10:04:00.000Z',
      payload: { conversationId: 'conv-1', message: unknownMsg },
    });
    events$.next({
      eventId: 'evt-unk-status',
      eventType: 'message.status.updated',
      tenantId: 'tenant-1',
      aggregateId: 'msg-unknown',
      occurredAt: '2026-12-03T10:04:02.000Z',
      payload: { conversationId: 'conv-1', messageId: 'msg-unknown', status: 'UNKNOWN' },
    });
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Status not confirmed');
  });

  it('extracts template parameters and sends components for templates like iceico_test', () => {
    const fixture = TestBed.createComponent(InboxComponent);
    fixture.detectChanges();

    httpMock
      .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations`)
      .flush({
        success: true,
        data: { items: [sampleConv], nextCursor: null, hasMore: false, unreadConversations: 1 },
      });
    httpMock
      .expectOne(`${environment.apiBaseUrl}/conversations/members`)
      .flush({ success: true, data: { members: [] } });
    httpMock
      .expectOne((r) => r.url === `${environment.apiBaseUrl}/templates`)
      .flush({
        success: true,
        data: {
          items: [
            {
              id: 'tpl-1',
              tenantId: 'tenant-1',
              wabaId: 'waba-1',
              metaTemplateId: 'meta-tpl-1',
              name: 'iceico_test',
              language: 'en_US',
              category: 'UTILITY',
              status: 'APPROVED',
              components: [
                { type: 'HEADER', format: 'TEXT', text: 'Address update' },
                {
                  type: 'BODY',
                  text: 'Hi {{1}}, your delivery address has been successfully updated to {{2}}. Contact {{3}} for any inquiries.',
                },
              ],
              qualityScore: null,
              rejectedReason: null,
              lastSyncedAt: '2026-12-09T00:00:00.000Z',
              createdAt: '2026-12-09T00:00:00.000Z',
              updatedAt: '2026-12-09T00:00:00.000Z',
            },
          ],
          nextCursor: null,
          hasMore: false,
        },
      });
    fixture.detectChanges();

    const comp = fixture.componentInstance;
    comp.selectConversation(sampleConv);
    httpMock
      .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
      .flush({ success: true, data: { items: [sampleMsg], nextCursor: null, hasMore: false } });
    httpMock
      .expectOne(`${environment.apiBaseUrl}/conversations/conv-1/read`)
      .flush({ success: true, data: { conversation: { ...sampleConv, unreadCount: 0 } } });

    comp.composerMode.set('TEMPLATE');
    comp.onSelectTemplate('tpl-1');
    fixture.detectChanges();

    // Body {{1}} pre-filled with contactName, {{2}} and {{3}} required before send
    expect(comp.templateParamValues()['body:1']).toBe('Riya Patel');
    expect(comp.canSendSelectedTemplate()).toBe(false);

    comp.setTemplateParamValue('body:2', 'MG Road, Pune');
    comp.setTemplateParamValue('body:3', '+91 9876543210');
    expect(comp.canSendSelectedTemplate()).toBe(true);

    comp.sendTemplateReply();
    const sendReq = httpMock.expectOne(`${environment.apiBaseUrl}/messages/template`);
    expect(sendReq.request.body).toEqual({
      contactId: 'contact-1',
      phoneNumberId: 'pn-1',
      templateId: 'tpl-1',
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: 'Riya Patel' },
            { type: 'text', text: 'MG Road, Pune' },
            { type: 'text', text: '+91 9876543210' },
          ],
        },
      ],
    });
    sendReq.flush({
      success: true,
      data: {
        message: {
          ...sampleMsg,
          id: 'msg-tpl-1',
          direction: 'OUTBOUND',
          type: 'TEMPLATE',
          status: 'QUEUED',
        },
        idempotent: false,
        dispatched: true,
      },
    });
  });
});
