import { HttpEventType, provideHttpClient } from '@angular/common/http';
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
      activeTenantPermissions: [
        'tenants:manage',
        'team:read',
        'team:manage',
        'contacts:read',
        'contacts:browse',
        'contacts:write',
        'inbox:read_assigned',
        'inbox:read_all',
        'inbox:assign',
        'inbox:manage_status',
        'messages:send',
        'templates:read',
      ],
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

  it('merges mediaAssetId on same-status message.status.updated for active & cached conversations and renders FAILED once', () => {
    const fixture = TestBed.createComponent(InboxComponent);
    fixture.detectChanges();
    flushInitialLoad();
    fixture.detectChanges();

    const comp = fixture.componentInstance;
    const conv2: ConversationDto = {
      ...sampleConv,
      id: 'conv-2',
      contactId: 'contact-2',
      contactName: 'Cached Contact',
    };
    const inboundMediaPending: MessageDto = {
      ...sampleMsg,
      id: 'msg-media-in-1',
      conversationId: 'conv-1',
      direction: 'INBOUND',
      type: 'IMAGE',
      status: 'DELIVERED',
      mediaAssetId: null,
      caption: 'Front gate photo',
    };
    const failedOutbound: MessageDto = {
      ...sampleMsg,
      id: 'msg-fail-1',
      conversationId: 'conv-1',
      direction: 'OUTBOUND',
      type: 'TEXT',
      status: 'FAILED',
      failureCode: '131000',
      failureMessage: 'Delivery failed',
      payload: { body: 'Failed reply' },
    };

    comp.selectConversation(sampleConv);
    httpMock
      .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
      .flush({
        success: true,
        data: { items: [inboundMediaPending, failedOutbound], nextCursor: null, hasMore: false },
      });
    httpMock
      .expectOne(`${environment.apiBaseUrl}/conversations/conv-1/read`)
      .flush({ success: true, data: { conversation: { ...sampleConv, unreadCount: 0 } } });
    fixture.detectChanges();

    // Verify duplicate FAILED failure alert was removed (renders once, not twice)
    const failMatches = (fixture.nativeElement as HTMLElement).textContent?.match(
      /Delivery failed/g,
    );
    expect(failMatches).toHaveLength(1);

    // 1. Active conversation receives message.status.updated with DELIVERED + mediaAssetId
    events$.next({
      eventId: 'evt-media-ready-1',
      eventType: 'message.status.updated',
      tenantId: 'tenant-1',
      aggregateId: 'msg-media-in-1',
      occurredAt: '2026-12-12T05:00:00.000Z',
      payload: {
        conversationId: 'conv-1',
        messageId: 'msg-media-in-1',
        status: 'DELIVERED',
        mediaAssetId: 'asset-uuid-1',
        updatedAt: '2026-12-12T05:00:00.000Z',
      },
    });
    const updatedActive = comp.messages().find((m) => m.id === 'msg-media-in-1');
    expect(updatedActive?.status).toBe('DELIVERED');
    expect(updatedActive?.mediaAssetId).toBe('asset-uuid-1');
    httpMock
      .expectOne(`${environment.apiBaseUrl}/media/asset-uuid-1/content`)
      .flush(new Blob(['img-bytes'], { type: 'image/jpeg' }));

    // 2. Patch without mediaAssetId must NOT erase existing mediaAssetId; duplicate event does not duplicate
    events$.next({
      eventId: 'evt-media-dup-1',
      eventType: 'message.status.updated',
      tenantId: 'tenant-1',
      aggregateId: 'msg-media-in-1',
      occurredAt: '2026-12-12T05:00:05.000Z',
      payload: {
        conversationId: 'conv-1',
        messageId: 'msg-media-in-1',
        status: 'DELIVERED',
        updatedAt: '2026-12-12T05:00:05.000Z',
      },
    });
    expect(comp.messages()).toHaveLength(2);
    expect(comp.messages().find((m) => m.id === 'msg-media-in-1')?.mediaAssetId).toBe(
      'asset-uuid-1',
    );

    // 3. Switch to conv-2 (caching conv-1 in conversationMessagesCache), then update conv-1 in background
    comp.selectConversation(conv2);
    httpMock
      .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-2/messages`)
      .flush({ success: true, data: { items: [], nextCursor: null, hasMore: false } });
    httpMock
      .expectOne(`${environment.apiBaseUrl}/conversations/conv-2/read`)
      .flush({ success: true, data: { conversation: { ...conv2, unreadCount: 0 } } });

    events$.next({
      eventId: 'evt-media-cached-1',
      eventType: 'message.created',
      tenantId: 'tenant-1',
      aggregateId: 'msg-media-cached',
      occurredAt: '2026-12-12T05:01:00.000Z',
      payload: {
        conversationId: 'conv-1',
        message: {
          ...inboundMediaPending,
          id: 'msg-media-cached',
          mediaAssetId: null,
        },
      },
    });
    events$.next({
      eventId: 'evt-media-cached-2',
      eventType: 'message.status.updated',
      tenantId: 'tenant-1',
      aggregateId: 'msg-media-cached',
      occurredAt: '2026-12-12T05:01:02.000Z',
      payload: {
        conversationId: 'conv-1',
        messageId: 'msg-media-cached',
        status: 'DELIVERED',
        mediaAssetId: 'asset-uuid-cached',
      },
    });

    // Switch back to conv-1 and verify cached message received the mediaAssetId
    comp.selectConversation(sampleConv);
    httpMock
      .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
      .flush({
        success: true,
        data: {
          items: [{ ...inboundMediaPending, id: 'msg-media-cached', mediaAssetId: null }],
          nextCursor: null,
          hasMore: false,
        },
      });
    httpMock
      .expectOne(`${environment.apiBaseUrl}/conversations/conv-1/read`)
      .flush({ success: true, data: { conversation: { ...sampleConv, unreadCount: 0 } } });
    expect(comp.messages().find((m) => m.id === 'msg-media-cached')?.mediaAssetId).toBe(
      'asset-uuid-cached',
    );
    httpMock
      .expectOne(`${environment.apiBaseUrl}/media/asset-uuid-cached/content`)
      .flush(new Blob(['cached-img'], { type: 'image/jpeg' }));
  });

  it('renders inbound IMAGE with loading/ready/error states, lightbox preview cleanup, and no duplicate requests', async () => {
    let urlSeq = 0;
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      urlSeq += 1;
      const u = `blob:http://localhost/test-${urlSeq}`;
      createdUrls.push(u);
      return u;
    });
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const fixture = TestBed.createComponent(InboxComponent);
      fixture.detectChanges();
      flushInitialLoad();
      fixture.detectChanges();

      const comp = fixture.componentInstance;
      const imgReadyMsg: MessageDto = {
        ...sampleMsg,
        id: 'msg-img-1',
        type: 'IMAGE',
        status: 'DELIVERED',
        mediaAssetId: 'asset-img-1',
        caption: 'Front entrance',
      };
      const imgFailMsg: MessageDto = {
        ...sampleMsg,
        id: 'msg-img-fail',
        type: 'IMAGE',
        status: 'DELIVERED',
        mediaAssetId: 'asset-img-blocked',
        caption: 'Blocked image',
      };

      comp.selectConversation(sampleConv);
      httpMock
        .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
        .flush({
          success: true,
          data: { items: [imgReadyMsg, imgFailMsg], nextCursor: null, hasMore: false },
        });
      httpMock
        .expectOne(`${environment.apiBaseUrl}/conversations/conv-1/read`)
        .flush({ success: true, data: { conversation: { ...sampleConv, unreadCount: 0 } } });
      fixture.detectChanges();

      // Loading placeholder visible while Blob is in flight
      expect((fixture.nativeElement as HTMLElement).textContent).toContain('Loading image...');
      expect((fixture.nativeElement as HTMLElement).textContent).toContain('Front entrance');

      // Flush image 1 -> ready; image 2 -> 403 MEDIA_BLOCKED
      const imgReq1 = httpMock.expectOne(`${environment.apiBaseUrl}/media/asset-img-1/content`);
      expect(imgReq1.request.responseType).toBe('blob');
      imgReq1.flush(new Blob(['jpeg-data'], { type: 'image/jpeg' }));

      const imgReq2 = httpMock.expectOne(
        `${environment.apiBaseUrl}/media/asset-img-blocked/content`,
      );
      imgReq2.flush(
        new Blob([JSON.stringify({ error: { code: 'MEDIA_BLOCKED', message: 'Blocked' } })], {
          type: 'application/json',
        }),
        { status: 403, statusText: 'Forbidden' },
      );
      await new Promise((r) => setTimeout(r, 0));
      fixture.detectChanges();

      const imgEl = (fixture.nativeElement as HTMLElement).querySelector(
        'img.inbox-media-img',
      ) as HTMLImageElement | null;
      expect(imgEl).not.toBeNull();
      expect(imgEl?.src).toBe('blob:http://localhost/test-1');
      expect((fixture.nativeElement as HTMLElement).textContent).toContain(
        'This file was blocked by security scanning.',
      );

      // Unrelated status update does NOT trigger duplicate image GET
      events$.next({
        eventId: 'evt-unrelated-1',
        eventType: 'message.status.updated',
        tenantId: 'tenant-1',
        aggregateId: 'msg-img-1',
        occurredAt: '2026-12-12T05:10:00.000Z',
        payload: { conversationId: 'conv-1', messageId: 'msg-img-1', status: 'DELIVERED' },
      });
      httpMock.expectNone(`${environment.apiBaseUrl}/media/asset-img-1/content`);

      // Click image button in DOM to open lightbox -> verify lightbox DOM and preview URL; click close button
      const imgBtn = (fixture.nativeElement as HTMLElement).querySelector(
        'button.inbox-media-img-btn',
      ) as HTMLButtonElement | null;
      expect(imgBtn).not.toBeNull();
      imgBtn?.click();
      fixture.detectChanges();
      expect(comp.activeImagePreview()?.objectUrl).toBe('blob:http://localhost/test-2');
      const lightboxImg = (fixture.nativeElement as HTMLElement).querySelector(
        '.inbox-lightbox-backdrop img.inbox-lightbox-img',
      ) as HTMLImageElement | null;
      expect(lightboxImg).not.toBeNull();
      expect(lightboxImg?.src).toBe('blob:http://localhost/test-2');

      const closeBtn = (fixture.nativeElement as HTMLElement).querySelector(
        'button[aria-label="Close image preview"]',
      ) as HTMLButtonElement | null;
      expect(closeBtn).not.toBeNull();
      closeBtn?.click();
      fixture.detectChanges();
      expect(comp.activeImagePreview()).toBeNull();
      expect(
        (fixture.nativeElement as HTMLElement).querySelector('.inbox-lightbox-backdrop'),
      ).toBeNull();
      expect(revokedUrls).toContain('blob:http://localhost/test-2');
      expect(revokedUrls).not.toContain('blob:http://localhost/test-1');

      // Destroy component revokes remaining bubble Object URL
      fixture.destroy();
      expect(revokedUrls).toContain('blob:http://localhost/test-1');
      expect(createdUrls).toEqual(['blob:http://localhost/test-1', 'blob:http://localhost/test-2']);
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it('handles inbound IMAGE realtime attachment, PDF download card, stale conversation switch, and URL cleanup', () => {
    let urlSeq = 0;
    const revokedUrls: string[] = [];
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      urlSeq += 1;
      return `blob:http://localhost/doc-${urlSeq}`;
    });
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const fixture = TestBed.createComponent(InboxComponent);
      fixture.detectChanges();
      flushInitialLoad();
      fixture.detectChanges();

      const comp = fixture.componentInstance;
      const conv2: ConversationDto = {
        ...sampleConv,
        id: 'conv-2',
        contactId: 'contact-2',
        contactName: 'Second Contact',
        unreadCount: 0,
      };
      const pendingImg: MessageDto = {
        ...sampleMsg,
        id: 'msg-rt-img',
        type: 'IMAGE',
        status: 'DELIVERED',
        mediaAssetId: null,
        caption: 'Arriving soon',
      };
      const docMsg: MessageDto = {
        ...sampleMsg,
        id: 'msg-doc-1',
        type: 'DOCUMENT',
        status: 'DELIVERED',
        mediaAssetId: 'asset-pdf-1',
        caption: 'Invoice PDF',
        payload: { originalFilename: 'invoice-2026.pdf', fileSize: 2048 },
      };

      comp.selectConversation(sampleConv);
      httpMock
        .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
        .flush({
          success: true,
          data: { items: [pendingImg, docMsg], nextCursor: null, hasMore: false },
        });
      httpMock
        .expectOne(`${environment.apiBaseUrl}/conversations/conv-1/read`)
        .flush({ success: true, data: { conversation: { ...sampleConv, unreadCount: 0 } } });
      fixture.detectChanges();

      // Processing placeholder shown while mediaAssetId is null
      expect((fixture.nativeElement as HTMLElement).textContent).toContain('Receiving image...');
      const docCard = (fixture.nativeElement as HTMLElement).querySelector('.inbox-doc-card');
      expect(docCard).not.toBeNull();
      expect(docCard?.textContent).toContain('invoice-2026.pdf');
      expect(docCard?.textContent).toContain('2 KB');
      expect(docCard?.textContent).toContain('Download PDF');
      expect((fixture.nativeElement as HTMLElement).textContent).toContain('Invoice PDF');

      // Click Download PDF button in DOM -> shows Downloading..., creates and immediately revokes temporary Blob URL
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      const downloadBtn = docCard?.querySelector('button') as HTMLButtonElement | null;
      expect(downloadBtn).not.toBeNull();
      downloadBtn?.click();
      fixture.detectChanges();
      expect(docCard?.textContent).toContain('Downloading...');

      const pdfReq = httpMock.expectOne(`${environment.apiBaseUrl}/media/asset-pdf-1/content`);
      expect(pdfReq.request.responseType).toBe('blob');
      pdfReq.flush(new Blob(['%PDF-1.4'], { type: 'application/pdf' }));
      fixture.detectChanges();
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokedUrls).toContain('blob:http://localhost/doc-1');
      expect(docCard?.textContent).toContain('Download PDF');
      clickSpy.mockRestore();

      // Realtime message.status.updated attaches mediaAssetId without changing DELIVERED status
      events$.next({
        eventId: 'evt-rt-media-1',
        eventType: 'message.status.updated',
        tenantId: 'tenant-1',
        aggregateId: 'msg-rt-img',
        occurredAt: '2026-12-12T05:15:00.000Z',
        payload: {
          conversationId: 'conv-1',
          messageId: 'msg-rt-img',
          status: 'DELIVERED',
          mediaAssetId: 'asset-rt-img-1',
        },
      });
      fixture.detectChanges();

      const rtReq = httpMock.expectOne(`${environment.apiBaseUrl}/media/asset-rt-img-1/content`);

      // Switch conversation while rtReq is in flight -> request cancelled, no Object URL attached
      comp.selectConversation(conv2);
      expect(rtReq.cancelled).toBe(true);
      httpMock
        .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-2/messages`)
        .flush({ success: true, data: { items: [], nextCursor: null, hasMore: false } });
      expect(comp.mediaStateMap()['asset-rt-img-1']).toBeUndefined();

      // Switch back to conv-1, load image, then switch away and verify Object URL revocation
      comp.selectConversation({ ...sampleConv, unreadCount: 0 });
      httpMock
        .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
        .flush({
          success: true,
          data: {
            items: [{ ...pendingImg, mediaAssetId: 'asset-rt-img-1' }],
            nextCursor: null,
            hasMore: false,
          },
        });
      httpMock
        .expectOne(`${environment.apiBaseUrl}/media/asset-rt-img-1/content`)
        .flush(new Blob(['img-bytes'], { type: 'image/jpeg' }));
      expect(comp.mediaStateMap()['asset-rt-img-1']?.objectUrl).toBe('blob:http://localhost/doc-2');

      comp.selectConversation(conv2);
      httpMock
        .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-2/messages`)
        .flush({ success: true, data: { items: [], nextCursor: null, hasMore: false } });
      expect(revokedUrls).toContain('blob:http://localhost/doc-2');
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it('validates outbound attachments, renders image/PDF/video previews, and revokes preview URLs on removal', () => {
    let urlSeq = 0;
    const revokedUrls: string[] = [];
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      urlSeq += 1;
      return `blob:http://localhost/preview-${urlSeq}`;
    });
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const fixture = TestBed.createComponent(InboxComponent);
      fixture.detectChanges();
      flushInitialLoad();
      fixture.detectChanges();

      const comp = fixture.componentInstance;
      comp.selectConversation({ ...sampleConv, unreadCount: 0 });
      httpMock
        .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
        .flush({ success: true, data: { items: [], nextCursor: null, hasMore: false } });
      fixture.detectChanges();

      const host = fixture.nativeElement as HTMLElement;
      const attachBtn = host.querySelector(
        'button[aria-label="Attach image, PDF, or video"]',
      ) as HTMLButtonElement | null;
      const fileInput = host.querySelector('input[type="file"]') as HTMLInputElement | null;
      expect(attachBtn).not.toBeNull();
      expect(fileInput).not.toBeNull();

      const inputClickSpy = vi.spyOn(fileInput!, 'click').mockImplementation(() => {});
      attachBtn?.click();
      expect(inputClickSpy).toHaveBeenCalledTimes(1);
      inputClickSpy.mockRestore();

      const selectFile = (file: File) => {
        comp.onAttachmentSelected({ target: { files: [file], value: 'fake' } } as unknown as Event);
        fixture.detectChanges();
      };

      // Invalid file type
      selectFile(new File(['exe'], 'malware.exe', { type: 'application/x-msdownload' }));
      expect(comp.pendingAttachment()).toBeNull();
      expect(host.textContent).toContain('Unsupported file format');

      // Oversized image (> 5 MB)
      const bigImg = new File(['x'], 'huge.png', { type: 'image/png' });
      Object.defineProperty(bigImg, 'size', { value: 6 * 1024 * 1024 });
      selectFile(bigImg);
      expect(comp.pendingAttachment()).toBeNull();
      expect(host.textContent).toContain('exceeds the maximum allowed size');

      // Valid IMAGE preview -> does not upload before Send
      selectFile(new File(['img'], 'photo.jpg', { type: 'image/jpeg' }));
      httpMock.expectNone(`${environment.apiBaseUrl}/media/upload`);
      const imgPreview = host.querySelector(
        'img.inbox-composer-preview-img',
      ) as HTMLImageElement | null;
      expect(imgPreview).not.toBeNull();
      expect(imgPreview?.src).toBe('blob:http://localhost/preview-1');
      expect(host.textContent).toContain('photo.jpg');

      // Remove attachment revokes preview URL
      const removeBtn = host.querySelector(
        'button[aria-label="Remove attachment"]',
      ) as HTMLButtonElement | null;
      removeBtn?.click();
      fixture.detectChanges();
      expect(comp.pendingAttachment()).toBeNull();
      expect(revokedUrls).toContain('blob:http://localhost/preview-1');

      // Valid PDF preview
      selectFile(new File(['%PDF'], 'brochure.pdf', { type: 'application/pdf' }));
      expect(host.querySelector('.inbox-composer-preview')?.textContent).toContain('brochure.pdf');
      expect(host.querySelector('.inbox-composer-preview')?.textContent).toContain('DOCUMENT');

      // Valid VIDEO preview
      selectFile(new File(['mp4'], 'demo.mp4', { type: 'video/mp4' }));
      const vidPreview = host.querySelector(
        'video.inbox-composer-preview-video',
      ) as HTMLVideoElement | null;
      expect(vidPreview).not.toBeNull();
      expect(vidPreview?.src).toBe('blob:http://localhost/preview-2');

      fixture.destroy();
      expect(revokedUrls).toContain('blob:http://localhost/preview-2');
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it('uploads outbound attachment with progress, handles retry with idempotencyKey, sends media, and updates realtime status', () => {
    let urlSeq = 0;
    const revokedUrls: string[] = [];
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      urlSeq += 1;
      return `blob:http://localhost/send-${urlSeq}`;
    });
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const fixture = TestBed.createComponent(InboxComponent);
      fixture.detectChanges();
      flushInitialLoad();
      fixture.detectChanges();

      const comp = fixture.componentInstance;
      comp.selectConversation({ ...sampleConv, unreadCount: 0 });
      httpMock
        .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
        .flush({ success: true, data: { items: [], nextCursor: null, hasMore: false } });
      fixture.detectChanges();

      const file = new File(['pdf-bytes'], 'quote.pdf', { type: 'application/pdf' });
      comp.onAttachmentSelected({ target: { files: [file], value: '' } } as unknown as Event);
      comp.textBody.set('Please find the quote attached');
      fixture.detectChanges();

      const idempotencyKey = comp.pendingAttachment()?.idempotencyKey;
      expect(idempotencyKey).toBeTruthy();

      // First Send -> fails upload, preserves attachment and idempotencyKey
      comp.sendReply();
      comp.sendReply(); // Duplicate submission blocked while uploadingMedia() is true
      const uploadReq1 = httpMock.expectOne(`${environment.apiBaseUrl}/media/upload`);
      expect(uploadReq1.request.body instanceof FormData).toBe(true);
      expect((uploadReq1.request.body as FormData).get('mediaType')).toBe('DOCUMENT');
      expect((uploadReq1.request.body as FormData).get('file')).toBeTruthy();

      uploadReq1.event({ type: HttpEventType.UploadProgress, loaded: 5, total: 10 });
      fixture.detectChanges();
      expect(comp.uploadProgress()).toBe(50);

      uploadReq1.flush(
        { error: { code: 'UPLOAD_FAILED', message: 'Temporary upload error' } },
        { status: 500, statusText: 'Server Error' },
      );
      fixture.detectChanges();
      expect(comp.uploadingMedia()).toBe(false);
      expect(comp.pendingAttachment()?.idempotencyKey).toBe(idempotencyKey);
      expect((fixture.nativeElement as HTMLElement).textContent).toContain(
        'Temporary upload error',
      );

      // Retry Send -> succeeds upload, then calls POST /messages/media
      comp.sendReply();
      const uploadReq2 = httpMock.expectOne(`${environment.apiBaseUrl}/media/upload`);
      uploadReq2.flush({
        success: true,
        data: {
          mediaAsset: {
            id: 'asset-out-pdf-1',
            mediaType: 'DOCUMENT',
            origin: 'USER_UPLOAD',
            mimeType: 'application/pdf',
            originalFilename: 'quote.pdf',
            fileSize: 9,
            checksumSha256: 'abc',
            processingStatus: 'READY',
            scanStatus: 'SKIPPED',
            createdAt: '2026-12-12T06:00:00.000Z',
          },
        },
      });
      fixture.detectChanges();

      const sendMediaReq = httpMock.expectOne(`${environment.apiBaseUrl}/messages/media`);
      expect(sendMediaReq.request.body).toEqual({
        contactId: sampleConv.contactId,
        phoneNumberId: sampleConv.phoneNumberId,
        mediaAssetId: 'asset-out-pdf-1',
        caption: 'Please find the quote attached',
        purpose: 'whatsapp_transactional',
        idempotencyKey,
      });

      const outboundMsg: MessageDto = {
        ...sampleMsg,
        id: 'msg-out-pdf-1',
        direction: 'OUTBOUND',
        type: 'DOCUMENT',
        status: 'QUEUED',
        mediaAssetId: 'asset-out-pdf-1',
        caption: 'Please find the quote attached',
        payload: { originalFilename: 'quote.pdf', fileSize: 9 },
      };
      sendMediaReq.flush({
        success: true,
        data: { message: outboundMsg, idempotent: false, dispatched: true },
      });
      fixture.detectChanges();

      // Attachment cleared and outgoing media shown in thread
      expect(comp.pendingAttachment()).toBeNull();
      expect(comp.textBody()).toBe('');
      expect((fixture.nativeElement as HTMLElement).textContent).toContain('quote.pdf');
      expect((fixture.nativeElement as HTMLElement).textContent).toContain('Waiting to send');

      // Realtime status update transitions QUEUED -> DELIVERED
      events$.next({
        eventId: 'evt-out-deliv-1',
        eventType: 'message.status.updated',
        tenantId: 'tenant-1',
        aggregateId: 'msg-out-pdf-1',
        occurredAt: '2026-12-12T06:00:05.000Z',
        payload: {
          conversationId: 'conv-1',
          messageId: 'msg-out-pdf-1',
          status: 'DELIVERED',
        },
      });
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).textContent).toContain('Delivered');

      fixture.destroy();
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it('reuses uploadedMediaAssetId and idempotencyKey after send failure, handles 401/403/caption errors, and cleans up on conversation switch during upload', () => {
    let urlSeq = 0;
    const revokedUrls: string[] = [];
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      urlSeq += 1;
      return `blob:http://localhost/retry-${urlSeq}`;
    });
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const fixture = TestBed.createComponent(InboxComponent);
      fixture.detectChanges();
      flushInitialLoad();
      fixture.detectChanges();

      const comp = fixture.componentInstance;
      const conv2: ConversationDto = {
        ...sampleConv,
        id: 'conv-2',
        contactId: 'contact-2',
        contactName: 'Second Contact',
        unreadCount: 0,
      };
      comp.selectConversation({ ...sampleConv, unreadCount: 0 });
      httpMock
        .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
        .flush({ success: true, data: { items: [], nextCursor: null, hasMore: false } });
      fixture.detectChanges();

      const imgFile = new File(['img-data'], 'photo.png', { type: 'image/png' });
      comp.onAttachmentSelected({ target: { files: [imgFile], value: '' } } as unknown as Event);
      fixture.detectChanges();

      // Caption > 1024 chars is rejected without uploading
      comp.textBody.set('x'.repeat(1025));
      comp.sendReply();
      httpMock.expectNone(`${environment.apiBaseUrl}/media/upload`);
      expect(comp.attachmentError()).toContain('Caption must be at most 1024 characters');

      // Valid caption -> upload succeeds, sendMedia fails with 422 window expired
      comp.textBody.set('Valid caption');
      const idempotencyKey = comp.pendingAttachment()!.idempotencyKey;
      comp.sendReply();
      const upReq = httpMock.expectOne(`${environment.apiBaseUrl}/media/upload`);
      upReq.flush({
        success: true,
        data: {
          mediaAsset: {
            id: 'asset-cached-1',
            mediaType: 'IMAGE',
            origin: 'USER_UPLOAD',
            mimeType: 'image/png',
            originalFilename: 'photo.png',
            fileSize: 8,
            checksumSha256: 'hash',
            processingStatus: 'READY',
            scanStatus: 'SKIPPED',
            createdAt: '2026-12-14T06:00:00.000Z',
          },
        },
      });

      const sendFail1 = httpMock.expectOne(`${environment.apiBaseUrl}/messages/media`);
      sendFail1.flush(
        { error: { code: 'OUTSIDE_WINDOW', message: '24-hour customer service window expired.' } },
        { status: 422, statusText: 'Unprocessable Entity' },
      );
      fixture.detectChanges();
      expect(comp.pendingAttachment()?.uploadedMediaAssetId).toBe('asset-cached-1');
      expect(comp.attachmentError()).toContain('24-hour customer service window expired');

      // Retry -> does NOT re-upload; reuses asset-cached-1 and same idempotencyKey; test 403 fallback
      comp.sendReply();
      httpMock.expectNone(`${environment.apiBaseUrl}/media/upload`);
      const sendFail2 = httpMock.expectOne(`${environment.apiBaseUrl}/messages/media`);
      expect(sendFail2.request.body.idempotencyKey).toBe(idempotencyKey);
      sendFail2.flush({}, { status: 403, statusText: 'Forbidden' });
      fixture.detectChanges();
      expect(comp.attachmentError()).toContain('permission to send media');

      // Retry again -> test 401 fallback
      comp.sendReply();
      const sendFail3 = httpMock.expectOne(`${environment.apiBaseUrl}/messages/media`);
      sendFail3.flush({}, { status: 401, statusText: 'Unauthorized' });
      fixture.detectChanges();
      expect(comp.attachmentError()).toContain('session has expired');

      // Switch conversation while a new upload is in flight -> cancels upload and revokes preview URL
      const vidFile = new File(['vid'], 'clip.mp4', { type: 'video/mp4' });
      comp.onAttachmentSelected({ target: { files: [vidFile], value: '' } } as unknown as Event);
      expect(revokedUrls).toContain('blob:http://localhost/retry-1');
      comp.textBody.set('Clip');
      comp.sendReply();
      const inFlightUpload = httpMock.expectOne(`${environment.apiBaseUrl}/media/upload`);

      comp.selectConversation(conv2);
      expect(inFlightUpload.cancelled).toBe(true);
      expect(comp.uploadingMedia()).toBe(false);
      expect(comp.pendingAttachment()).toBeNull();
      expect(revokedUrls).toContain('blob:http://localhost/retry-2');
      httpMock
        .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-2/messages`)
        .flush({ success: true, data: { items: [], nextCursor: null, hasMore: false } });

      fixture.destroy();
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it('renders authenticated VIDEO playback in thread and protects outgoing media against out-of-order status regression', () => {
    let urlSeq = 0;
    const revokedUrls: string[] = [];
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      urlSeq += 1;
      return `blob:http://localhost/vid-${urlSeq}`;
    });
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const fixture = TestBed.createComponent(InboxComponent);
      fixture.detectChanges();
      flushInitialLoad();
      fixture.detectChanges();

      const comp = fixture.componentInstance;
      const outVideoMsg: MessageDto = {
        ...sampleMsg,
        id: 'msg-out-vid-1',
        direction: 'OUTBOUND',
        type: 'VIDEO',
        status: 'DELIVERED',
        mediaAssetId: 'asset-vid-1',
        caption: 'Product demo video',
        payload: { originalFilename: 'demo.mp4', fileSize: 1024 },
      };

      comp.selectConversation({ ...sampleConv, unreadCount: 0 });
      httpMock
        .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
        .flush({
          success: true,
          data: { items: [outVideoMsg], nextCursor: null, hasMore: false },
        });
      fixture.detectChanges();

      expect((fixture.nativeElement as HTMLElement).textContent).toContain('Loading video...');
      const vidReq = httpMock.expectOne(`${environment.apiBaseUrl}/media/asset-vid-1/content`);
      expect(vidReq.request.responseType).toBe('blob');
      vidReq.flush(new Blob(['mp4-bytes'], { type: 'video/mp4' }));
      fixture.detectChanges();

      const videoEl = (fixture.nativeElement as HTMLElement).querySelector(
        'video.inbox-media-video',
      ) as HTMLVideoElement | null;
      expect(videoEl).not.toBeNull();
      expect(videoEl?.src).toBe('blob:http://localhost/vid-1');
      expect(videoEl?.controls).toBe(true);
      expect((fixture.nativeElement as HTMLElement).textContent).toContain('Product demo video');

      // Out-of-order SENT event must not regress DELIVERED status
      events$.next({
        eventId: 'evt-ooo-1',
        eventType: 'message.status.updated',
        tenantId: 'tenant-1',
        aggregateId: 'msg-out-vid-1',
        occurredAt: '2026-12-14T06:05:00.000Z',
        payload: { conversationId: 'conv-1', messageId: 'msg-out-vid-1', status: 'SENT' },
      });
      fixture.detectChanges();
      expect(comp.messages()[0]?.status).toBe('DELIVERED');
      expect((fixture.nativeElement as HTMLElement).textContent).toContain('Delivered');

      fixture.destroy();
      expect(revokedUrls).toContain('blob:http://localhost/vid-1');
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it('requires and uploads header image when sending an IMAGE-header template in Template mode', () => {
    const revokedUrls: string[] = [];
    const createSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:http://localhost/tpl-hdr-1');
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const fixture = TestBed.createComponent(InboxComponent);
      fixture.detectChanges();
      flushInitialLoad();
      fixture.detectChanges();

      const comp = fixture.componentInstance;
      comp.templates.set([
        {
          id: 'tpl-img-hdr-1',
          wabaId: 'waba-1',
          metaWabaId: 'meta-waba-1',
          wabaDisplayName: 'Test WABA',
          metaTemplateId: 'meta-tpl-1',
          name: 'new_product_announcement',
          language: 'en',
          category: 'MARKETING',
          status: 'APPROVED',
          components: [
            { type: 'HEADER', format: 'IMAGE' },
            { type: 'BODY', text: 'Hello {{1}}, check out our new collection!' },
          ],
          providerMetadata: {},
          lastSyncedAt: '2026-12-14T00:00:00.000Z',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
        },
      ]);

      comp.selectConversation({ ...sampleConv, unreadCount: 0 });
      httpMock
        .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
        .flush({ success: true, data: { items: [], nextCursor: null, hasMore: false } });
      fixture.detectChanges();

      comp.composerMode.set('TEMPLATE');
      comp.onSelectTemplate('tpl-img-hdr-1');
      fixture.detectChanges();

      expect(
        (fixture.nativeElement as HTMLElement).querySelector('#inboxTemplateHeaderImage'),
      ).not.toBeNull();
      expect(comp.canSendSelectedTemplate()).toBe(false);

      // Upload header image
      const imgFile = new File(['png'], 'promo.png', { type: 'image/png' });
      comp.onTemplateHeaderImageSelected({
        target: { files: [imgFile], value: '' },
      } as unknown as Event);
      const upReq = httpMock.expectOne(`${environment.apiBaseUrl}/media/upload`);
      expect((upReq.request.body as FormData).get('mediaType')).toBe('IMAGE');
      upReq.flush({
        success: true,
        data: {
          mediaAsset: {
            id: 'asset-tpl-hdr-1',
            mediaType: 'IMAGE',
            origin: 'USER_UPLOAD',
            mimeType: 'image/png',
            originalFilename: 'promo.png',
            fileSize: 3,
            checksumSha256: 'abc',
            processingStatus: 'READY',
            scanStatus: 'SKIPPED',
            createdAt: '2026-12-14T00:00:00.000Z',
          },
        },
      });
      fixture.detectChanges();

      expect(comp.canSendSelectedTemplate()).toBe(true);

      comp.sendTemplateReply();
      const sendReq = httpMock.expectOne(`${environment.apiBaseUrl}/messages/template`);
      expect(sendReq.request.body).toEqual({
        contactId: sampleConv.contactId,
        phoneNumberId: sampleConv.phoneNumberId,
        templateId: 'tpl-img-hdr-1',
        headerMediaAssetId: 'asset-tpl-hdr-1',
        components: [{ type: 'body', parameters: [{ type: 'text', text: 'Riya Patel' }] }],
      });
      sendReq.flush({
        success: true,
        data: {
          message: {
            ...sampleMsg,
            id: 'msg-tpl-hdr-1',
            direction: 'OUTBOUND',
            type: 'TEMPLATE',
            status: 'QUEUED',
            templateId: 'tpl-img-hdr-1',
            templateName: 'new_product_announcement',
            mediaAssetId: 'asset-tpl-hdr-1',
          },
          idempotent: false,
          dispatched: true,
        },
      });
      fixture.detectChanges();

      expect(comp.templateHeaderMediaAssetId()).toBeNull();
      expect(revokedUrls).toContain('blob:http://localhost/tpl-hdr-1');
      fixture.destroy();
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it('supports quoted reply preview, cancel, failure preservation, rendering unavailable quote, and scroll/highlight navigation', () => {
    const fixture = TestBed.createComponent(InboxComponent);
    fixture.detectChanges();
    flushInitialLoad();
    fixture.detectChanges();

    const comp = fixture.componentInstance;
    const origInbound: MessageDto = {
      ...sampleMsg,
      id: 'msg-orig-1',
      direction: 'INBOUND',
      type: 'TEXT',
      status: 'DELIVERED',
      metaMessageId: 'wamid.orig.1',
      payload: { body: 'Can you confirm my order?' },
    };
    const unavailableQuoteMsg: MessageDto = {
      ...sampleMsg,
      id: 'msg-unavail-1',
      direction: 'INBOUND',
      type: 'TEXT',
      status: 'DELIVERED',
      metaMessageId: 'wamid.unavail.1',
      replyToMessageId: null,
      replyToMetaMessageId: 'wamid.missing.old',
      replyToMessage: null,
      payload: { body: 'Replying to an older message' },
    };

    comp.selectConversation({ ...sampleConv, unreadCount: 0 });
    httpMock
      .expectOne((r) => r.url === `${environment.apiBaseUrl}/conversations/conv-1/messages`)
      .flush({
        success: true,
        data: { items: [origInbound, unavailableQuoteMsg], nextCursor: null, hasMore: false },
      });
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.textContent).toContain('Original message unavailable');

    // Click Reply button on origInbound -> shows composer reply preview
    const replyBtn = host.querySelector(
      'button[aria-label="Reply to this message"]',
    ) as HTMLButtonElement | null;
    expect(replyBtn).not.toBeNull();
    replyBtn?.click();
    fixture.detectChanges();
    expect(host.querySelector('.inbox-composer-reply')?.textContent).toContain('Riya Patel');
    expect(host.querySelector('.inbox-composer-reply')?.textContent).toContain(
      'Can you confirm my order?',
    );

    // Cancel clears replyTarget
    const cancelBtn = host.querySelector(
      'button[aria-label="Cancel reply"]',
    ) as HTMLButtonElement | null;
    cancelBtn?.click();
    fixture.detectChanges();
    expect(comp.replyTarget()).toBeNull();

    // Select again, send -> failure preserves replyTarget; retry succeeds -> clears replyTarget and renders quote box
    comp.startReplyTo(origInbound);
    comp.textBody.set('Yes, your order is confirmed!');
    comp.sendReply();
    const failReq = httpMock.expectOne(`${environment.apiBaseUrl}/messages/text`);
    expect(failReq.request.body.replyToMessageId).toBe('msg-orig-1');
    failReq.flush(
      { error: { message: 'Temporary error' } },
      { status: 500, statusText: 'Server Error' },
    );
    fixture.detectChanges();
    expect(comp.replyTarget()?.id).toBe('msg-orig-1');

    comp.sendReply();
    const okReq = httpMock.expectOne(`${environment.apiBaseUrl}/messages/text`);
    expect(okReq.request.body.replyToMessageId).toBe('msg-orig-1');
    okReq.flush({
      success: true,
      data: {
        message: {
          ...sampleMsg,
          id: 'msg-reply-out-1',
          direction: 'OUTBOUND',
          type: 'TEXT',
          status: 'QUEUED',
          replyToMessageId: 'msg-orig-1',
          replyToMetaMessageId: 'wamid.orig.1',
          replyToMessage: {
            id: 'msg-orig-1',
            metaMessageId: 'wamid.orig.1',
            direction: 'INBOUND',
            type: 'TEXT',
            senderName: 'Riya Patel',
            textPreview: 'Can you confirm my order?',
            mediaAssetId: null,
            caption: null,
          },
          payload: { body: 'Yes, your order is confirmed!' },
        },
        idempotent: false,
        dispatched: true,
      },
    });
    fixture.detectChanges();

    expect(comp.replyTarget()).toBeNull();
    const quoteBtn = host.querySelector('button.inbox-quote-box') as HTMLButtonElement | null;
    expect(quoteBtn).not.toBeNull();
    expect(quoteBtn?.textContent).toContain('Can you confirm my order?');

    // Clicking quote box highlights original message
    quoteBtn?.click();
    fixture.detectChanges();
    expect(comp.highlightedMessageId()).toBe('msg-orig-1');
    fixture.destroy();
  });
});
