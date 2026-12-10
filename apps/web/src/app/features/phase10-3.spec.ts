import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import type {
  CampaignAudiencePreviewDto,
  CampaignDto,
  CampaignRecipientDto,
  ContactGroupDto,
  MessageTemplateDto,
} from '@whatsapp-saas/shared-types';
import { of, Subject, throwError } from 'rxjs';
import { vi } from 'vitest';
import {
  formatUtcIsoToLocalDateTimeInput,
  parseLocalDateTimeInputToUtcIso,
} from './campaigns/campaign-status-badge';
import { CampaignsListComponent } from './campaigns/campaigns-list.component';
import { CampaignDetailComponent } from './campaigns/campaign-detail.component';
import { CampaignWizardComponent } from './campaigns/campaign-wizard.component';
import { CampaignsApiService } from './campaigns/campaigns.service';
import { GroupsApiService } from './groups/groups.service';
import { TemplatesApiService } from './templates/templates.service';

function makeCampaign(overrides: Partial<CampaignDto> = {}): CampaignDto {
  return {
    id: 'camp-1',
    tenantId: 'ten-1',
    name: 'Holiday Promo',
    description: 'December offer',
    status: 'DRAFT',
    campaignType: 'BROADCAST',
    templateId: 'tpl-1',
    templateName: 'promo_dec',
    templateLanguage: 'en_US',
    config: { audience: { groupIds: ['grp-1'] } },
    materializationStatus: 'NOT_STARTED',
    materializedAt: null,
    audienceSummary: null,
    scheduledAt: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    createdByUserId: 'usr-1',
    updatedByUserId: null,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    ...overrides,
  };
}

const SAMPLE_TEMPLATES: MessageTemplateDto[] = [
  {
    id: 'tpl-1',
    wabaId: 'waba-1',
    metaWabaId: '12345',
    wabaDisplayName: 'Main WABA',
    metaTemplateId: 'meta-1',
    name: 'promo_dec',
    language: 'en_US',
    category: 'MARKETING',
    status: 'APPROVED',
    components: [
      { type: 'HEADER', format: 'TEXT', text: 'Winter Sale' },
      { type: 'BODY', text: 'Hi {{1}}, enjoy 20% off today!' },
      { type: 'FOOTER', text: 'Reply STOP to opt out' },
    ],
    providerMetadata: {},
    lastSyncedAt: '2026-12-05T00:00:00.000Z',
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  },
];

const SAMPLE_GROUPS: ContactGroupDto[] = [
  {
    id: 'grp-1',
    name: 'VIP Customers',
    description: 'High value contacts',
    memberCount: 25,
    archived: false,
    archivedAt: null,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  },
];

describe('Phase 10.3 Campaign Creation & Template Configuration UI', () => {
  it('CampaignsListComponent handles loading, empty, error/retry, search/status filters, cursor pagination, and 401/403 errors', () => {
    const firstPage$ = new Subject<{
      items: CampaignDto[];
      nextCursor: string | null;
      hasMore: boolean;
    }>();

    const campaignsApiMock = {
      list: vi
        .fn()
        .mockReturnValueOnce(firstPage$.asObservable())
        .mockReturnValueOnce(
          of({
            items: [makeCampaign({ id: 'camp-2', name: 'Second Page Campaign' })],
            nextCursor: null,
            hasMore: false,
          }),
        )
        .mockReturnValueOnce(
          of({
            items: [],
            nextCursor: null,
            hasMore: false,
          }),
        )
        .mockReturnValueOnce(
          throwError(
            () =>
              new HttpErrorResponse({
                status: 403,
                error: { error: { message: 'Forbidden' } },
              }),
          ),
        )
        .mockReturnValueOnce(
          throwError(
            () =>
              new HttpErrorResponse({
                status: 401,
                error: { error: { message: 'Unauthorized' } },
              }),
          ),
        ),
      delete: vi.fn().mockReturnValue(of({ deleted: true, id: 'camp-1' })),
    };

    TestBed.configureTestingModule({
      imports: [CampaignsListComponent],
      providers: [provideRouter([]), { provide: CampaignsApiService, useValue: campaignsApiMock }],
    });

    const fixture = TestBed.createComponent(CampaignsListComponent);
    fixture.detectChanges();

    // 1. Loading state
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Loading campaigns...');
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('.table-responsive'),
    ).not.toBeNull();

    // Emit first page with cursor pagination
    firstPage$.next({
      items: [makeCampaign({ id: 'camp-1', name: 'Holiday Promo' })],
      nextCursor: 'camp-1',
      hasMore: true,
    });
    firstPage$.complete();
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Holiday Promo');
    expect(text).toContain('Load More Campaigns');

    // 2. Cursor pagination append
    fixture.componentInstance.loadCampaigns(true);
    fixture.detectChanges();
    expect(campaignsApiMock.list).toHaveBeenLastCalledWith({
      search: undefined,
      status: 'ALL',
      cursor: 'camp-1',
      limit: 20,
    });
    expect(fixture.componentInstance.campaigns()).toHaveLength(2);

    // 3. Search & status filtering + empty state
    fixture.componentInstance.search = 'Missing';
    fixture.componentInstance.statusFilter = 'SCHEDULED';
    fixture.componentInstance.loadCampaigns(false);
    fixture.detectChanges();
    expect(campaignsApiMock.list).toHaveBeenLastCalledWith({
      search: 'Missing',
      status: 'SCHEDULED',
      cursor: undefined,
      limit: 20,
    });
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('No campaigns found');

    // 4. Forbidden (403) error & Unauthorized (401) error
    fixture.componentInstance.loadCampaigns(false);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain(
      'You do not have permission to perform this campaign action.',
    );

    fixture.componentInstance.loadCampaigns(false);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain(
      'Your session has expired. Please sign in again.',
    );
  });

  it('CampaignWizardComponent validates name, previews template components, runs audience preview/exclusions, prevents duplicate submit, and materializes', () => {
    const previewResponse: CampaignAudiencePreviewDto = {
      campaignId: 'camp-new',
      groupIds: ['grp-1'],
      selectedCount: 10,
      deduplicatedCount: 9,
      duplicateCount: 1,
      eligibleCount: 6,
      excludedCount: 3,
      materializedCount: 0,
      batchCount: 1,
      exclusionsByReason: {
        INVALID_PHONE: 1,
        ARCHIVED_CONTACT: 0,
        CONSENT_OPTED_OUT: 1,
        CONSENT_UNKNOWN: 1,
      },
    };

    const matSubject = new Subject<{
      campaign: CampaignDto;
      summary: CampaignAudiencePreviewDto;
      alreadyMaterialized: boolean;
    }>();

    const campaignsApiMock = {
      create: vi.fn().mockReturnValue(of(makeCampaign({ id: 'camp-new', name: 'Spring Launch' }))),
      update: vi.fn().mockReturnValue(of(makeCampaign({ id: 'camp-new', name: 'Spring Launch' }))),
      previewAudience: vi.fn().mockReturnValue(of(previewResponse)),
      materializeAudience: vi.fn().mockReturnValue(matSubject.asObservable()),
    };
    const templatesApiMock = {
      list: vi.fn().mockReturnValue(of({ items: SAMPLE_TEMPLATES, page: 1, pageSize: 100 })),
    };
    const groupsApiMock = {
      list: vi.fn().mockReturnValue(of({ items: SAMPLE_GROUPS, page: 1, pageSize: 100 })),
    };

    TestBed.configureTestingModule({
      imports: [CampaignWizardComponent],
      providers: [
        provideRouter([{ path: 'campaigns/:campaignId', component: CampaignDetailComponent }]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({}) } },
        },
        { provide: CampaignsApiService, useValue: campaignsApiMock },
        { provide: TemplatesApiService, useValue: templatesApiMock },
        { provide: GroupsApiService, useValue: groupsApiMock },
      ],
    });

    const fixture = TestBed.createComponent(CampaignWizardComponent);
    fixture.detectChanges();

    // 1. Validation blocks advancing without campaign name
    fixture.componentInstance.goToStep(2);
    expect(fixture.componentInstance.step()).toBe(1);
    expect(fixture.componentInstance.error()).toContain('Campaign name is required');

    // 2. Step 1 -> Step 2 Template selection & preview
    fixture.componentInstance.name = 'Spring Launch';
    fixture.componentInstance.goToStep(2);
    fixture.componentInstance.selectedTemplateId.set('tpl-1');
    fixture.detectChanges();
    const step2Text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(step2Text).toContain('Winter Sale');
    expect(step2Text).toContain('Hi {{1}}, enjoy 20% off today!');
    expect(step2Text).toContain('Variable {{1}}');
    expect(fixture.componentInstance.hasMissingVariables()).toBe(true);
    fixture.componentInstance.setTemplateVariable(1, 'snapshot.displayName');
    expect(fixture.componentInstance.hasMissingVariables()).toBe(false);

    // 3. Step 3 Audience selection -> Step 4 Preview & exclusion reasons
    fixture.componentInstance.goToStep(3);
    fixture.componentInstance.toggleGroup('grp-1');
    fixture.componentInstance.goToStep(4);
    fixture.componentInstance.runPreview();
    fixture.detectChanges();

    expect(campaignsApiMock.create).toHaveBeenCalledTimes(1);
    expect(campaignsApiMock.previewAudience).toHaveBeenCalledWith('camp-new', {
      groupIds: ['grp-1'],
      filters: undefined,
      batchSize: 100,
    });
    const step4Text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(step4Text).toContain('Estimated Eligible');
    expect(step4Text).toContain('Marketing Opt-Out');
    expect(step4Text).toContain('Unknown Marketing Consent');

    // 4. Step 5 Materialize & duplicate submission prevention
    fixture.componentInstance.goToStep(5);
    fixture.componentInstance.saveDraft(true);
    fixture.componentInstance.saveDraft(true); // Duplicate click ignored while submitting
    expect(campaignsApiMock.update).toHaveBeenCalledTimes(1);
    expect(campaignsApiMock.materializeAudience).toHaveBeenCalledTimes(1);

    matSubject.next({
      campaign: makeCampaign({ id: 'camp-new', materializationStatus: 'COMPLETED' }),
      summary: previewResponse,
      alreadyMaterialized: false,
    });
    matSubject.complete();
  });

  it('CampaignDetailComponent renders immutable snapshot data separately from liveContact and restricts lifecycle actions', () => {
    const recipient: CampaignRecipientDto = {
      id: 'rec-1',
      tenantId: 'ten-1',
      campaignId: 'camp-1',
      contactId: 'ct-1',
      status: 'PENDING',
      snapshotVersion: 1,
      snapshot: {
        version: 1,
        contactId: 'ct-1',
        phoneE164: '+919800000001',
        displayName: 'Frozen Snapshot Name',
        attributes: {},
        sourceGroupIds: ['grp-1'],
        consentStatusAtSnapshot: 'OPTED_IN',
        capturedAt: '2026-12-05T01:00:00.000Z',
      },
      liveContact: {
        name: 'Edited Live Name',
        phoneE164: '+919899999999',
        consentStatus: 'OPTED_OUT',
      },
      messageId: null,
      errorCode: null,
      failureMessage: null,
      queuedAt: null,
      sentAt: null,
      deliveredAt: null,
      readAt: null,
      failedAt: null,
      createdAt: '2026-12-05T01:00:00.000Z',
      updatedAt: '2026-12-05T01:00:00.000Z',
    };

    const campaignsApiMock = {
      get: vi.fn().mockReturnValue(of(makeCampaign({ materializationStatus: 'COMPLETED' }))),
      getStats: vi.fn().mockReturnValue(
        of({
          campaignId: 'camp-1',
          totalRecipients: 1,
          byStatus: {
            PENDING: 1,
            QUEUED: 0,
            PROCESSING: 0,
            SENT: 0,
            DELIVERED: 0,
            READ: 0,
            FAILED: 0,
            SKIPPED: 0,
            UNKNOWN: 0,
            CANCELLED: 0,
          },
        }),
      ),
      getAudienceStatus: vi.fn().mockReturnValue(
        of({
          campaignId: 'camp-1',
          materializationStatus: 'COMPLETED',
          materializedAt: '2026-12-05T01:00:00.000Z',
          materializationLeaseExpiresAt: null,
          materializationError: null,
          summary: {
            selectedCount: 2,
            deduplicatedCount: 2,
            duplicateCount: 0,
            eligibleCount: 1,
            excludedCount: 1,
            materializedCount: 1,
            batchCount: 1,
            exclusionsByReason: {
              INVALID_PHONE: 0,
              ARCHIVED_CONTACT: 0,
              CONSENT_OPTED_OUT: 1,
              CONSENT_UNKNOWN: 0,
            },
          },
        }),
      ),
      listRecipients: vi
        .fn()
        .mockReturnValue(of({ items: [recipient], nextCursor: null, hasMore: false })),
      listExclusions: vi.fn().mockReturnValue(of({ items: [], nextCursor: null, hasMore: false })),
      update: vi.fn(),
      delete: vi.fn(),
    };
    const groupsApiMock = {
      list: vi.fn().mockReturnValue(of({ items: SAMPLE_GROUPS, page: 1, pageSize: 100 })),
    };

    TestBed.configureTestingModule({
      imports: [CampaignDetailComponent],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ campaignId: 'camp-1' }) } },
        },
        { provide: CampaignsApiService, useValue: campaignsApiMock },
        { provide: GroupsApiService, useValue: groupsApiMock },
      ],
    });

    const fixture = TestBed.createComponent(CampaignDetailComponent);
    fixture.detectChanges();

    // Lifecycle restrictions: Delete Draft hidden when materialized; no internal dispatch/pause buttons
    const overviewText = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(overviewText).toContain('Schedule Campaign');
    expect(overviewText).toContain('Cancel Campaign');
    expect(overviewText).not.toContain('Delete Draft');
    expect(overviewText).not.toContain('Pause Campaign');
    expect(overviewText).not.toContain('Dispatch Now');

    // Recipients tab displays authoritative snapshot values without overwriting by liveContact
    fixture.componentInstance.selectTab('recipients');
    fixture.detectChanges();
    const recText = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(recText).toContain('Frozen Snapshot Name');
    expect(recText).toContain('+919800000001');
    expect(recText).toContain('Live Contact: Edited Live Name');
  });

  it('F1: invalidates stale audience preview when groups, consent filter, search filter, or batchSize change', () => {
    const previewResponse: CampaignAudiencePreviewDto = {
      campaignId: 'camp-1',
      groupIds: ['grp-1'],
      selectedCount: 5,
      deduplicatedCount: 5,
      duplicateCount: 0,
      eligibleCount: 5,
      excludedCount: 0,
      materializedCount: 0,
      batchCount: 1,
      exclusionsByReason: {
        INVALID_PHONE: 0,
        ARCHIVED_CONTACT: 0,
        CONSENT_OPTED_OUT: 0,
        CONSENT_UNKNOWN: 0,
      },
    };

    const campaignsApiMock = {
      create: vi.fn().mockReturnValue(of(makeCampaign({ id: 'camp-1' }))),
      update: vi.fn().mockReturnValue(of(makeCampaign({ id: 'camp-1' }))),
      previewAudience: vi.fn().mockReturnValue(of(previewResponse)),
    };
    const templatesApiMock = {
      list: vi.fn().mockReturnValue(of({ items: SAMPLE_TEMPLATES, page: 1, pageSize: 100 })),
    };
    const groupsApiMock = {
      list: vi.fn().mockReturnValue(
        of({
          items: [...SAMPLE_GROUPS, { ...SAMPLE_GROUPS[0]!, id: 'grp-2', name: 'New Leads' }],
          page: 1,
          pageSize: 100,
        }),
      ),
    };

    TestBed.configureTestingModule({
      imports: [CampaignWizardComponent],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({}) } },
        },
        { provide: CampaignsApiService, useValue: campaignsApiMock },
        { provide: TemplatesApiService, useValue: templatesApiMock },
        { provide: GroupsApiService, useValue: groupsApiMock },
      ],
    });

    const fixture = TestBed.createComponent(CampaignWizardComponent);
    fixture.detectChanges();
    const comp = fixture.componentInstance;
    comp.name = 'F1 Campaign';
    comp.toggleGroup('grp-1');
    comp.runPreview();
    expect(comp.previewResult()).not.toBeNull();

    // 1. Group change clears preview
    comp.toggleGroup('grp-2');
    expect(comp.previewResult()).toBeNull();

    // 2. Consent filter change clears preview
    comp.runPreview();
    expect(comp.previewResult()).not.toBeNull();
    comp.filterConsentStatus = 'OPTED_IN';
    comp.onAudienceInputChanged();
    expect(comp.previewResult()).toBeNull();

    // 3. Search filter change clears preview
    comp.runPreview();
    expect(comp.previewResult()).not.toBeNull();
    comp.filterSearch = 'Alice';
    comp.onAudienceInputChanged();
    expect(comp.previewResult()).toBeNull();

    // 4. Batch size change clears preview
    comp.runPreview();
    expect(comp.previewResult()).not.toBeNull();
    comp.batchSize = 250;
    comp.onAudienceInputChanged();
    expect(comp.previewResult()).toBeNull();
  });

  it('F2: formats UTC scheduledAt into local datetime-local without offset drift and preserves instant on edit-save round trip', () => {
    const utcIso = '2026-12-10T10:30:00.000Z';
    const localFormatted = formatUtcIsoToLocalDateTimeInput(utcIso);
    const expectedDate = new Date(utcIso);
    const pad = (n: number) => String(n).padStart(2, '0');
    const expectedLocal = `${expectedDate.getFullYear()}-${pad(expectedDate.getMonth() + 1)}-${pad(expectedDate.getDate())}T${pad(expectedDate.getHours())}:${pad(expectedDate.getMinutes())}`;

    expect(localFormatted).toBe(expectedLocal);
    expect(localFormatted.endsWith('Z')).toBe(false);

    const roundTripIso = parseLocalDateTimeInputToUtcIso(localFormatted);
    expect(roundTripIso).toBe(utcIso);

    expect(formatUtcIsoToLocalDateTimeInput('not-a-date')).toBe('');
    expect(formatUtcIsoToLocalDateTimeInput(null)).toBe('');
    expect(parseLocalDateTimeInputToUtcIso('invalid-local')).toBeNull();
    expect(parseLocalDateTimeInputToUtcIso('')).toBeNull();

    // Full component edit-and-save round trip
    const scheduledCamp = makeCampaign({
      id: 'camp-sched',
      campaignType: 'SCHEDULED',
      scheduledAt: utcIso,
    });
    const campaignsApiMock = {
      get: vi.fn().mockReturnValue(of(scheduledCamp)),
      update: vi.fn().mockReturnValue(of(scheduledCamp)),
    };
    const templatesApiMock = {
      list: vi.fn().mockReturnValue(of({ items: SAMPLE_TEMPLATES, page: 1, pageSize: 100 })),
    };
    const groupsApiMock = {
      list: vi.fn().mockReturnValue(of({ items: SAMPLE_GROUPS, page: 1, pageSize: 100 })),
    };

    TestBed.configureTestingModule({
      imports: [CampaignWizardComponent],
      providers: [
        provideRouter([{ path: 'campaigns/:campaignId', component: CampaignDetailComponent }]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ campaignId: 'camp-sched' }) } },
        },
        { provide: CampaignsApiService, useValue: campaignsApiMock },
        { provide: TemplatesApiService, useValue: templatesApiMock },
        { provide: GroupsApiService, useValue: groupsApiMock },
      ],
    });

    const fixture = TestBed.createComponent(CampaignWizardComponent);
    fixture.detectChanges();
    expect(fixture.componentInstance.scheduledAtLocal).toBe(expectedLocal);

    fixture.componentInstance.saveDraft(false);
    expect(campaignsApiMock.update).toHaveBeenCalledWith(
      'camp-sched',
      expect.objectContaining({
        scheduledAt: utcIso,
      }),
    );
  });

  it('F3: supersedes stale dashboard, recipient, and exclusion responses when filters change while in flight', () => {
    const req1$ = new Subject<{
      items: CampaignDto[];
      nextCursor: string | null;
      hasMore: boolean;
    }>();
    const req2$ = new Subject<{
      items: CampaignDto[];
      nextCursor: string | null;
      hasMore: boolean;
    }>();

    const listMock = vi
      .fn()
      .mockReturnValueOnce(req1$.asObservable())
      .mockReturnValueOnce(req2$.asObservable());

    TestBed.configureTestingModule({
      imports: [CampaignsListComponent],
      providers: [
        provideRouter([]),
        { provide: CampaignsApiService, useValue: { list: listMock, delete: vi.fn() } },
      ],
    });

    const listFixture = TestBed.createComponent(CampaignsListComponent);
    listFixture.detectChanges();
    expect(listFixture.componentInstance.loading()).toBe(true);

    // Switch filter while req1$ is still in flight -> req2$ executes and supersedes req1$
    listFixture.componentInstance.statusFilter = 'DRAFT';
    listFixture.componentInstance.loadCampaigns(false);
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(listMock).toHaveBeenLastCalledWith({
      search: undefined,
      status: 'DRAFT',
      cursor: undefined,
      limit: 20,
    });

    // Even if req1$ emits after req2$ (if uncancelled), switchMap ignores req1$
    req1$.next({
      items: [makeCampaign({ id: 'stale', name: 'Stale Campaign' })],
      nextCursor: 'stale-cur',
      hasMore: true,
    });
    req2$.next({
      items: [makeCampaign({ id: 'fresh', name: 'Fresh Draft Campaign' })],
      nextCursor: null,
      hasMore: false,
    });
    listFixture.detectChanges();

    expect(listFixture.componentInstance.campaigns().map((c) => c.id)).toEqual(['fresh']);
    expect(listFixture.componentInstance.loading()).toBe(false);
    expect(listFixture.componentInstance.hasMore()).toBe(false);

    // Detail component rapid recipient & exclusion filter switches
    TestBed.resetTestingModule();
    const rec1$ = new Subject<{
      items: CampaignRecipientDto[];
      nextCursor: string | null;
      hasMore: boolean;
    }>();
    const rec2$ = new Subject<{
      items: CampaignRecipientDto[];
      nextCursor: string | null;
      hasMore: boolean;
    }>();
    const ex1$ = new Subject<{
      items: Array<{
        id: string;
        tenantId: string;
        campaignId: string;
        contactId: string;
        reason: 'CONSENT_OPTED_OUT';
        detail: string;
        snapshot: Record<string, unknown>;
        createdAt: string;
      }>;
      nextCursor: string | null;
      hasMore: boolean;
    }>();
    const ex2$ = new Subject<{
      items: Array<{
        id: string;
        tenantId: string;
        campaignId: string;
        contactId: string;
        reason: 'INVALID_PHONE';
        detail: string;
        snapshot: Record<string, unknown>;
        createdAt: string;
      }>;
      nextCursor: string | null;
      hasMore: boolean;
    }>();

    const detailApiMock = {
      get: vi.fn().mockReturnValue(of(makeCampaign({ id: 'camp-1' }))),
      getStats: vi
        .fn()
        .mockReturnValue(of({ campaignId: 'camp-1', totalRecipients: 0, byStatus: {} })),
      getAudienceStatus: vi.fn().mockReturnValue(
        of({
          campaignId: 'camp-1',
          materializationStatus: 'NOT_STARTED',
          materializedAt: null,
          materializationLeaseExpiresAt: null,
          materializationError: null,
          summary: null,
        }),
      ),
      listRecipients: vi
        .fn()
        .mockReturnValueOnce(rec1$.asObservable())
        .mockReturnValueOnce(rec2$.asObservable()),
      listExclusions: vi
        .fn()
        .mockReturnValueOnce(ex1$.asObservable())
        .mockReturnValueOnce(ex2$.asObservable()),
    };

    TestBed.configureTestingModule({
      imports: [CampaignDetailComponent],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ campaignId: 'camp-1' }) } },
        },
        { provide: CampaignsApiService, useValue: detailApiMock },
        {
          provide: GroupsApiService,
          useValue: { list: vi.fn().mockReturnValue(of({ items: SAMPLE_GROUPS })) },
        },
      ],
    });

    const detailFixture = TestBed.createComponent(CampaignDetailComponent);
    detailFixture.detectChanges();

    detailFixture.componentInstance.recipientStatusFilter = 'PENDING';
    detailFixture.componentInstance.loadRecipients(false);
    detailFixture.componentInstance.recipientStatusFilter = 'FAILED';
    detailFixture.componentInstance.loadRecipients(false);
    rec1$.next({ items: [], nextCursor: 'old', hasMore: true });
    rec2$.next({
      items: [
        {
          id: 'rec-fresh',
          tenantId: 'ten-1',
          campaignId: 'camp-1',
          contactId: 'ct-1',
          status: 'FAILED',
          snapshotVersion: 1,
          snapshot: { phoneE164: '+919800000001', displayName: 'Fresh Failed' },
          liveContact: {
            name: 'Fresh Failed',
            phoneE164: '+919800000001',
            consentStatus: 'OPTED_IN',
          },
          messageId: null,
          errorCode: null,
          failureMessage: null,
          queuedAt: null,
          sentAt: null,
          deliveredAt: null,
          readAt: null,
          failedAt: null,
          createdAt: '2026-12-05T00:00:00.000Z',
          updatedAt: '2026-12-05T00:00:00.000Z',
        },
      ],
      nextCursor: null,
      hasMore: false,
    });
    expect(detailFixture.componentInstance.recipients().map((r) => r.id)).toEqual(['rec-fresh']);

    detailFixture.componentInstance.exclusionReasonFilter = 'CONSENT_OPTED_OUT';
    detailFixture.componentInstance.loadExclusions(false);
    detailFixture.componentInstance.exclusionReasonFilter = 'INVALID_PHONE';
    detailFixture.componentInstance.loadExclusions(false);
    ex1$.next({ items: [], nextCursor: 'old', hasMore: true });
    ex2$.next({
      items: [
        {
          id: 'ex-fresh',
          tenantId: 'ten-1',
          campaignId: 'camp-1',
          contactId: 'ct-2',
          reason: 'INVALID_PHONE',
          detail: 'Invalid E.164',
          snapshot: { phoneE164: '12345', displayName: 'Bad Phone' },
          createdAt: '2026-12-05T00:00:00.000Z',
        },
      ],
      nextCursor: null,
      hasMore: false,
    });
    expect(detailFixture.componentInstance.exclusions().map((e) => e.id)).toEqual(['ex-fresh']);
  });

  it('handles materialization failure, FAILED retry, and Refresh Status for expired IN_PROGRESS lease', () => {
    const failedCamp = makeCampaign({
      id: 'camp-fail',
      materializationStatus: 'IN_PROGRESS',
    });
    const expiredStatus = {
      campaignId: 'camp-fail',
      materializationStatus: 'IN_PROGRESS' as const,
      materializedAt: null,
      materializationLeaseExpiresAt: new Date(Date.now() - 10_000).toISOString(),
      materializationError: null,
      summary: null,
    };

    const campaignsApiMock = {
      get: vi.fn().mockReturnValue(of(failedCamp)),
      getStats: vi
        .fn()
        .mockReturnValue(of({ campaignId: 'camp-fail', totalRecipients: 0, byStatus: {} })),
      getAudienceStatus: vi
        .fn()
        .mockReturnValueOnce(
          of({
            ...expiredStatus,
            materializationLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
        )
        .mockReturnValueOnce(of(expiredStatus))
        .mockReturnValueOnce(
          of({
            ...expiredStatus,
            materializationStatus: 'COMPLETED' as const,
          }),
        )
        .mockReturnValue(
          of({
            ...expiredStatus,
            materializationStatus: 'COMPLETED' as const,
          }),
        ),
      materializeAudience: vi
        .fn()
        .mockReturnValueOnce(
          throwError(
            () =>
              new HttpErrorResponse({
                status: 409,
                error: { error: { message: 'Materialization failed mid-batch' } },
              }),
          ),
        )
        .mockReturnValueOnce(
          of({
            campaign: makeCampaign({ id: 'camp-fail', materializationStatus: 'COMPLETED' }),
            summary: {
              selectedCount: 1,
              deduplicatedCount: 1,
              duplicateCount: 0,
              eligibleCount: 1,
              excludedCount: 0,
              materializedCount: 1,
              batchCount: 1,
              exclusionsByReason: {
                INVALID_PHONE: 0,
                ARCHIVED_CONTACT: 0,
                CONSENT_OPTED_OUT: 0,
                CONSENT_UNKNOWN: 0,
              },
            },
            alreadyMaterialized: false,
          }),
        ),
      listRecipients: vi.fn().mockReturnValue(of({ items: [], nextCursor: null, hasMore: false })),
      listExclusions: vi.fn().mockReturnValue(of({ items: [], nextCursor: null, hasMore: false })),
    };

    TestBed.configureTestingModule({
      imports: [CampaignDetailComponent],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ campaignId: 'camp-fail' }) } },
        },
        { provide: CampaignsApiService, useValue: campaignsApiMock },
        {
          provide: GroupsApiService,
          useValue: { list: vi.fn().mockReturnValue(of({ items: SAMPLE_GROUPS })) },
        },
      ],
    });

    const fixture = TestBed.createComponent(CampaignDetailComponent);
    fixture.detectChanges();

    // Active lease blocks retry initially
    expect(fixture.componentInstance.canMaterializeOrRetry()).toBe(false);

    // Refresh Status detects expired lease -> enables retry
    fixture.componentInstance.refreshAudienceStatus();
    expect(fixture.componentInstance.canMaterializeOrRetry()).toBe(true);

    // First materialize fails -> shows error
    fixture.componentInstance.materializeAudience();
    expect(fixture.componentInstance.error()).toBe('Materialization failed mid-batch');

    // Second materialize succeeds
    fixture.componentInstance.materializeAudience();
    expect(fixture.componentInstance.campaign()?.materializationStatus).toBe('COMPLETED');
  });
});
