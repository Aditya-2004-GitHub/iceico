import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { vi } from 'vitest';
import type { CampaignDto, CampaignStatsDto } from '@whatsapp-saas/shared-types';
import { CampaignDetailComponent } from './campaigns/campaign-detail.component';
import { CampaignsApiService } from './campaigns/campaigns.service';
import { GroupsApiService } from './groups/groups.service';

describe('Phase 10.4.3 Campaign Sending UI Controls', () => {
  it('renders Start Sending button for materialized DRAFT campaign and dispatches on click', async () => {
    const mockCampaign: CampaignDto = {
      id: 'camp-1',
      tenantId: 't-1',
      name: 'Spring Promo',
      description: null,
      status: 'DRAFT',
      campaignType: 'BROADCAST',
      templateId: 'tpl-1',
      templateName: 'spring_promo',
      templateLanguage: 'en_US',
      config: { templateVariables: { '1': 'snapshot.displayName' } },
      materializationStatus: 'COMPLETED',
      materializedAt: '2026-12-05T10:00:00.000Z',
      audienceSummary: null,
      scheduledAt: null,
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      dispatchGeneration: 0,
      dispatchPreparedAt: null,
      dispatchError: null,
      createdByUserId: 'u-1',
      updatedByUserId: 'u-1',
      createdAt: '2026-12-05T09:00:00.000Z',
      updatedAt: '2026-12-05T10:00:00.000Z',
    };
    const mockStats: CampaignStatsDto = {
      campaignId: 'camp-1',
      totalRecipients: 5,
      byStatus: {
        PENDING: 5,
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
    };

    const campaignsApiMock = {
      get: vi.fn().mockReturnValue(of(mockCampaign)),
      getStats: vi.fn().mockReturnValue(of(mockStats)),
      getAudienceStatus: vi.fn().mockReturnValue(
        of({
          campaignId: 'camp-1',
          materializationStatus: 'COMPLETED',
          materializedAt: '2026-12-05T10:00:00.000Z',
          materializationLeaseExpiresAt: null,
          materializationError: null,
          summary: null,
        }),
      ),
      dispatch: vi.fn().mockReturnValue(
        of({
          campaign: { ...mockCampaign, status: 'QUEUED', dispatchGeneration: 1 },
          enqueued: true,
          alreadyDispatched: false,
        }),
      ),
      listRecipients: vi.fn().mockReturnValue(of({ items: [], nextCursor: null, hasMore: false })),
      listExclusions: vi.fn().mockReturnValue(of({ items: [], nextCursor: null, hasMore: false })),
    };

    await TestBed.configureTestingModule({
      imports: [CampaignDetailComponent],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ campaignId: 'camp-1' }) } },
        },
        { provide: CampaignsApiService, useValue: campaignsApiMock },
        {
          provide: GroupsApiService,
          useValue: { list: vi.fn().mockReturnValue(of({ items: [] })) },
        },
      ],
    }).compileComponents();

    const fixture: ComponentFixture<CampaignDetailComponent> =
      TestBed.createComponent(CampaignDetailComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Start Sending Campaign');
    expect(el.textContent).toContain('Refresh Status');
    expect(el.textContent).toContain('Delivery Progress');

    const startBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Start Sending Campaign'),
    );
    expect(startBtn).toBeTruthy();
    startBtn!.click();
    fixture.detectChanges();

    expect(campaignsApiMock.dispatch).toHaveBeenCalledWith('camp-1');
    expect(fixture.componentInstance.campaign()?.status).toBe('QUEUED');
  });
});
