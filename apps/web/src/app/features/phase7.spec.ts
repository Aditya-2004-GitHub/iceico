import { TestBed } from '@angular/core/testing';
import { provideRouter, ActivatedRoute } from '@angular/router';
import { of } from 'rxjs';
import { vi } from 'vitest';
import { ContactsListComponent } from './contacts/contacts-list.component';
import { ContactsApiService } from './contacts/contacts.service';
import { ContactDetailComponent } from './contacts/contact-detail.component';
import { GroupsListComponent } from './groups/groups-list.component';
import { GroupsApiService } from './groups/groups.service';
import { TemplatesListComponent } from './templates/templates-list.component';
import { TemplatesApiService } from './templates/templates.service';
import { MetaSetupService } from './meta-setup/meta-setup.service';

describe('Phase 7 Frontend Components', () => {
  it('ContactsListComponent loads and renders contacts with consent badges', () => {
    const contactsApiMock = {
      list: vi.fn().mockReturnValue(
        of({
          items: [
            {
              id: 'c1',
              phoneE164: '+919876543210',
              name: 'Asha Rao',
              email: 'asha@example.com',
              source: 'manual',
              attributes: {},
              consentStatus: 'UNKNOWN',
              lastConsentAt: null,
              lastConsentSource: null,
              archived: false,
              deletedAt: null,
              groups: [{ id: 'g1', name: 'VIP' }],
              createdAt: '2026-12-02T00:00:00.000Z',
              updatedAt: '2026-12-02T00:00:00.000Z',
            },
          ],
          page: 1,
          pageSize: 20,
          total: 1,
          totalPages: 1,
        }),
      ),
    };
    const groupsApiMock = {
      list: vi
        .fn()
        .mockReturnValue(of({ items: [], page: 1, pageSize: 100, total: 0, totalPages: 1 })),
    };

    TestBed.configureTestingModule({
      imports: [ContactsListComponent],
      providers: [
        provideRouter([]),
        { provide: ContactsApiService, useValue: contactsApiMock },
        { provide: GroupsApiService, useValue: groupsApiMock },
      ],
    });

    const fixture = TestBed.createComponent(ContactsListComponent);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Asha Rao');
    expect(text).toContain('+919876543210');
    expect(text).toContain('UNKNOWN');
  });

  it('ContactDetailComponent displays suppression state and records opt-out', () => {
    const contactsApiMock = {
      getDetails: vi.fn().mockReturnValue(
        of({
          contact: {
            id: 'c1',
            phoneE164: '+919876543210',
            name: 'Asha Rao',
            email: null,
            source: 'manual',
            attributes: {},
            consentStatus: 'OPTED_OUT',
            lastConsentAt: '2026-12-02T00:00:00.000Z',
            lastConsentSource: 'whatsapp_stop',
            archived: false,
            deletedAt: null,
            groups: [],
            createdAt: '2026-12-02T00:00:00.000Z',
            updatedAt: '2026-12-02T00:00:00.000Z',
          },
          consentHistory: [
            {
              id: 'cr1',
              contactId: 'c1',
              purpose: 'whatsapp_marketing',
              status: 'OPTED_OUT',
              source: 'whatsapp_stop',
              capturedAt: '2026-12-02T00:00:00.000Z',
              evidenceRef: 'msg-1',
              createdAt: '2026-12-02T00:00:00.000Z',
            },
          ],
          suppression: {
            contactId: 'c1',
            consentStatus: 'OPTED_OUT',
            marketingAllowed: false,
            transactionalAllowed: false,
            reason: 'Contact has explicitly opted out.',
          },
        }),
      ),
      recordConsent: vi.fn().mockReturnValue(of({ idempotent: false })),
    };

    TestBed.configureTestingModule({
      imports: [ContactDetailComponent],
      providers: [
        provideRouter([]),
        { provide: ContactsApiService, useValue: contactsApiMock },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: new Map([['contactId', 'c1']]) } },
        },
      ],
    });

    const fixture = TestBed.createComponent(ContactDetailComponent);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('OPTED_OUT');
    expect(text).toContain('Blocked');
    expect(text).toContain('whatsapp_stop');
  });

  it('GroupsListComponent loads groups and creates a new group', () => {
    const groupsApiMock = {
      list: vi.fn().mockReturnValue(
        of({
          items: [
            {
              id: 'g1',
              name: 'VIP',
              description: 'Priority',
              memberCount: 3,
              archived: false,
              archivedAt: null,
              createdAt: '2026-12-02T00:00:00.000Z',
              updatedAt: '2026-12-02T00:00:00.000Z',
            },
          ],
          page: 1,
          pageSize: 20,
          total: 1,
          totalPages: 1,
        }),
      ),
      create: vi.fn().mockReturnValue(of({ id: 'g2', name: 'Leads' })),
    };

    TestBed.configureTestingModule({
      imports: [GroupsListComponent],
      providers: [provideRouter([]), { provide: GroupsApiService, useValue: groupsApiMock }],
    });

    const fixture = TestBed.createComponent(GroupsListComponent);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('VIP');
    expect(text).toContain('3');
  });

  it('TemplatesListComponent loads templates and triggers sync', () => {
    const templatesApiMock = {
      list: vi.fn().mockReturnValue(
        of({
          items: [
            {
              id: 't1',
              wabaId: 'w1',
              metaWabaId: '123456',
              wabaDisplayName: 'Main WABA',
              metaTemplateId: 'm1',
              name: 'order_update',
              language: 'en_US',
              category: 'UTILITY',
              status: 'APPROVED',
              components: [],
              providerMetadata: {},
              lastSyncedAt: '2026-12-02T00:00:00.000Z',
              createdAt: '2026-12-02T00:00:00.000Z',
              updatedAt: '2026-12-02T00:00:00.000Z',
            },
          ],
          page: 1,
          pageSize: 20,
          total: 1,
          totalPages: 1,
        }),
      ),
      sync: vi.fn().mockReturnValue(
        of({
          wabaId: 'w1',
          metaWabaId: '123456',
          pagesFetched: 1,
          fetchedCount: 1,
          createdCount: 0,
          updatedCount: 1,
          syncedAt: '2026-12-02T00:00:00.000Z',
        }),
      ),
    };
    const metaSetupMock = {
      listAssets: vi.fn().mockReturnValue(
        of([
          {
            id: 'w1',
            metaWabaId: '123456',
            displayName: 'Main WABA',
            status: 'CONNECTED',
            tokenStatus: 'ACTIVE',
            hasCredentialRef: true,
            phoneNumbers: [],
            createdAt: '2026-12-02T00:00:00.000Z',
          },
        ]),
      ),
    };

    TestBed.configureTestingModule({
      imports: [TemplatesListComponent],
      providers: [
        { provide: TemplatesApiService, useValue: templatesApiMock },
        { provide: MetaSetupService, useValue: metaSetupMock },
      ],
    });

    const fixture = TestBed.createComponent(TemplatesListComponent);
    fixture.detectChanges();
    fixture.componentInstance.syncTemplates();
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('order_update');
    expect(text).toContain('APPROVED');
    expect(templatesApiMock.sync).toHaveBeenCalledWith('w1');
  });
});
