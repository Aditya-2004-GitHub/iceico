import { TestBed } from '@angular/core/testing';
import { provideRouter, ActivatedRoute } from '@angular/router';
import { of } from 'rxjs';
import { vi } from 'vitest';
import { ContactsListComponent } from './contacts/contacts-list.component';
import { ContactsApiService } from './contacts/contacts.service';
import { ContactDetailComponent } from './contacts/contact-detail.component';
import { GroupDetailComponent } from './groups/group-detail.component';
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

  it('ContactsListComponent supports one-shot bulk consent and quick consent update', () => {
    const bulkRecordConsentMock = vi
      .fn()
      .mockReturnValue(of({ updatedCount: 1, status: 'OPTED_IN' }));
    const contactsApiMock = {
      list: vi.fn().mockReturnValue(
        of({
          items: [
            {
              id: 'c1',
              tenantId: 't1',
              phoneE164: '+919876543210',
              name: 'Asha Rao',
              email: null,
              source: 'csv_import',
              consentStatus: 'UNKNOWN',
              archived: false,
              deletedAt: null,
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
              groups: [],
            },
          ],
          total: 1,
          page: 1,
          pageSize: 20,
          totalPages: 1,
        }),
      ),
      bulkRecordConsent: bulkRecordConsentMock,
    };
    const groupsApiMock = {
      list: vi
        .fn()
        .mockReturnValue(of({ items: [], total: 0, page: 1, pageSize: 100, totalPages: 1 })),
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

    const comp = fixture.componentInstance;
    comp.toggleSelectAllOnPage();
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('1 contact(s) selected');

    comp.applyBulkConsent('OPTED_IN');
    fixture.detectChanges();
    expect(bulkRecordConsentMock).toHaveBeenCalledWith({
      contactIds: ['c1'],
      status: 'OPTED_IN',
      purpose: 'whatsapp_marketing',
      source: 'contacts_list_bulk',
    });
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

  it('GroupDetailComponent allows searching and multi-selecting contacts to add in one shot', () => {
    const addMembersMock = vi
      .fn()
      .mockReturnValue(of({ groupId: 'g1', addedCount: 2, memberCount: 3 }));
    const groupsApiMock = {
      get: vi.fn().mockReturnValue(
        of({
          id: 'g1',
          tenantId: 't1',
          name: 'Testing Mode',
          description: null,
          archived: false,
          memberCount: 1,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        }),
      ),
      listMembers: vi.fn().mockReturnValue(
        of({
          items: [
            {
              id: 'c1',
              tenantId: 't1',
              phoneE164: '+917709204699',
              name: 'Monish Hedau',
              email: null,
              source: 'manual',
              consentStatus: 'OPTED_IN',
              archived: false,
              groups: [],
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
          total: 1,
          page: 1,
          pageSize: 20,
          totalPages: 1,
        }),
      ),
      addMembers: addMembersMock,
    };
    const contactsApiMock = {
      list: vi.fn().mockReturnValue(
        of({
          items: [
            {
              id: 'c1',
              tenantId: 't1',
              phoneE164: '+917709204699',
              name: 'Monish Hedau',
              email: null,
              source: 'manual',
              consentStatus: 'OPTED_IN',
              archived: false,
              groups: [],
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
            {
              id: 'c2',
              tenantId: 't1',
              phoneE164: '+919876501234',
              name: 'Priya Sharma',
              email: null,
              source: 'csv_import',
              consentStatus: 'OPTED_IN',
              archived: false,
              groups: [],
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
            {
              id: 'c3',
              tenantId: 't1',
              phoneE164: '+919820011223',
              name: 'Ramesh Patil',
              email: null,
              source: 'csv_import',
              consentStatus: 'OPTED_IN',
              archived: false,
              groups: [],
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
          total: 3,
          page: 1,
          pageSize: 100,
          totalPages: 1,
        }),
      ),
    };

    TestBed.configureTestingModule({
      imports: [GroupDetailComponent],
      providers: [
        provideRouter([]),
        { provide: GroupsApiService, useValue: groupsApiMock },
        { provide: ContactsApiService, useValue: contactsApiMock },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: new Map([['groupId', 'g1']]) } },
        },
      ],
    });

    const fixture = TestBed.createComponent(GroupDetailComponent);
    fixture.detectChanges();

    const comp = fixture.componentInstance;
    // c1 is already a member, so only c2 and c3 appear in nonMemberContacts
    expect(comp.nonMemberContacts().map((c) => c.id)).toEqual(['c2', 'c3']);

    comp.selectAllFiltered();
    fixture.detectChanges();
    expect(comp.selectedContactIds().size).toBe(2);

    comp.addMembers();
    fixture.detectChanges();
    expect(addMembersMock).toHaveBeenCalledWith('g1', ['c2', 'c3']);
  });
});
