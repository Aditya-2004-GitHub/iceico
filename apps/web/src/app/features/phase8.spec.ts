import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { vi } from 'vitest';
import { MessagesListComponent } from './messages/messages-list.component';
import { MessageComposeComponent } from './messages/message-compose.component';
import { MessageDetailComponent } from './messages/message-detail.component';
import { MessagesApiService } from './messages/messages.service';
import { ContactsApiService } from './contacts/contacts.service';
import { TemplatesApiService } from './templates/templates.service';

describe('Phase 8 Frontend Messaging Components', () => {
  it('MessagesListComponent renders messages and status badges', () => {
    const messagesApiMock = {
      list: vi.fn().mockReturnValue(
        of({
          items: [
            {
              id: 'm1',
              conversationId: 'c1',
              wabaId: 'w1',
              phoneNumberId: 'p1',
              contactId: 'ct1',
              contactName: 'Asha Rao',
              contactPhoneE164: '+919876543210',
              direction: 'OUTBOUND',
              type: 'TEXT',
              status: 'DELIVERED',
              purpose: 'whatsapp_transactional',
              templateId: null,
              templateName: null,
              templateLanguage: null,
              metaMessageId: 'wamid.1',
              idempotencyKey: null,
              failureCode: null,
              failureMessage: null,
              attemptCount: 1,
              payload: { body: 'Order dispatched' },
              sentAt: '2026-12-03T00:00:00.000Z',
              deliveredAt: '2026-12-03T00:01:00.000Z',
              readAt: null,
              failedAt: null,
              cancelledAt: null,
              createdAt: '2026-12-03T00:00:00.000Z',
              updatedAt: '2026-12-03T00:01:00.000Z',
            },
          ],
          nextCursor: null,
          hasMore: false,
        }),
      ),
    };

    TestBed.configureTestingModule({
      imports: [MessagesListComponent],
      providers: [provideRouter([]), { provide: MessagesApiService, useValue: messagesApiMock }],
    });

    const fixture = TestBed.createComponent(MessagesListComponent);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Asha Rao');
    expect(text).toContain('DELIVERED');
    expect(text).toContain('Order dispatched');
  });

  it('MessageComposeComponent validates form and loads contacts & approved templates', () => {
    const contactsApiMock = {
      list: vi
        .fn()
        .mockReturnValue(of({ items: [], page: 1, pageSize: 100, total: 0, totalPages: 1 })),
    };
    const templatesApiMock = {
      list: vi
        .fn()
        .mockReturnValue(of({ items: [], page: 1, pageSize: 100, total: 0, totalPages: 1 })),
    };
    const messagesApiMock = {
      sendText: vi.fn(),
      sendTemplate: vi.fn(),
    };

    TestBed.configureTestingModule({
      imports: [MessageComposeComponent],
      providers: [
        provideRouter([]),
        { provide: ContactsApiService, useValue: contactsApiMock },
        { provide: TemplatesApiService, useValue: templatesApiMock },
        { provide: MessagesApiService, useValue: messagesApiMock },
      ],
    });

    const fixture = TestBed.createComponent(MessageComposeComponent);
    fixture.detectChanges();
    expect(fixture.componentInstance.isFormValid()).toBe(false);
    fixture.componentInstance.contactId = 'c1';
    fixture.componentInstance.body = 'Hello';
    expect(fixture.componentInstance.isFormValid()).toBe(true);
  });

  it('MessageDetailComponent renders status timeline events', () => {
    const messagesApiMock = {
      getDetails: vi.fn().mockReturnValue(
        of({
          message: {
            id: 'm1',
            conversationId: 'c1',
            wabaId: 'w1',
            phoneNumberId: 'p1',
            contactId: 'ct1',
            contactName: 'Asha Rao',
            contactPhoneE164: '+919876543210',
            direction: 'OUTBOUND',
            type: 'TEXT',
            status: 'READ',
            purpose: 'whatsapp_transactional',
            templateId: null,
            templateName: null,
            templateLanguage: null,
            metaMessageId: 'wamid.1',
            idempotencyKey: null,
            failureCode: null,
            failureMessage: null,
            attemptCount: 1,
            payload: { body: 'Hi' },
            sentAt: '2026-12-03T00:00:00.000Z',
            deliveredAt: '2026-12-03T00:01:00.000Z',
            readAt: '2026-12-03T00:02:00.000Z',
            failedAt: null,
            cancelledAt: null,
            createdAt: '2026-12-03T00:00:00.000Z',
            updatedAt: '2026-12-03T00:02:00.000Z',
          },
          events: [
            {
              id: 'e1',
              messageId: 'm1',
              previousStatus: null,
              eventType: 'QUEUED',
              source: 'api',
              providerEventId: null,
              providerTimestamp: null,
              occurredAt: '2026-12-03T00:00:00.000Z',
              createdAt: '2026-12-03T00:00:00.000Z',
            },
          ],
        }),
      ),
    };

    TestBed.configureTestingModule({
      imports: [MessageDetailComponent],
      providers: [
        provideRouter([]),
        { provide: MessagesApiService, useValue: messagesApiMock },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: new Map([['messageId', 'm1']]) } },
        },
      ],
    });

    const fixture = TestBed.createComponent(MessageDetailComponent);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('READ');
    expect(text).toContain('wamid.1');
    expect(text).toContain('QUEUED');
  });
});
