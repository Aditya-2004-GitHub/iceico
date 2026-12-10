import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import { of } from 'rxjs';
import { vi } from 'vitest';
import type { MessageTemplateDto } from '@whatsapp-saas/shared-types';
import { CampaignWizardComponent } from './campaign-wizard.component';
import { CampaignsApiService } from './campaigns.service';
import { TemplatesApiService } from '../templates/templates.service';
import { GroupsApiService } from '../groups/groups.service';

describe('CampaignWizardComponent Template Selection & Review', () => {
  it('displays selected APPROVED template on Review, preserves across steps, and persists templateId on create', async () => {
    const approvedTpl: MessageTemplateDto = {
      id: 'tpl-app-1',
      wabaId: 'w-1',
      metaWabaId: 'meta-waba-1',
      wabaDisplayName: 'Test WABA',
      metaTemplateId: 'meta-1',
      name: 'hello_world_promo',
      language: 'en_US',
      category: 'MARKETING',
      status: 'APPROVED',
      components: [{ type: 'BODY', text: 'Hello {{1}}' }],
      providerMetadata: {},
      lastSyncedAt: '2026-12-08T00:00:00.000Z',
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    };
    const pendingTpl: MessageTemplateDto = {
      ...approvedTpl,
      id: 'tpl-pend-2',
      name: 'pending_promo',
      status: 'PENDING',
    };

    const createMock = vi.fn().mockReturnValue(
      of({
        id: 'camp-new-1',
        tenantId: 't-1',
        name: 'Testing Bulk megs',
        description: 'New testing',
        status: 'DRAFT',
        campaignType: 'BROADCAST',
        templateId: 'tpl-app-1',
        templateName: 'hello_world_promo',
        templateLanguage: 'en_US',
        config: {},
        materializationStatus: 'NOT_STARTED',
        materializedAt: null,
        audienceSummary: null,
        scheduledAt: null,
        startedAt: null,
        completedAt: null,
        cancelledAt: null,
        createdByUserId: 'u-1',
        updatedByUserId: 'u-1',
        createdAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
      }),
    );

    await TestBed.configureTestingModule({
      imports: [CampaignWizardComponent],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({}) } },
        },
        {
          provide: CampaignsApiService,
          useValue: { create: createMock, update: vi.fn(), get: vi.fn() },
        },
        {
          provide: TemplatesApiService,
          useValue: { list: vi.fn().mockReturnValue(of({ items: [approvedTpl, pendingTpl] })) },
        },
        {
          provide: GroupsApiService,
          useValue: { list: vi.fn().mockReturnValue(of({ items: [] })) },
        },
      ],
    }).compileComponents();

    const router = TestBed.inject(Router);
    vi.spyOn(router, 'navigate').mockResolvedValue(true);

    const fixture: ComponentFixture<CampaignWizardComponent> =
      TestBed.createComponent(CampaignWizardComponent);
    const comp = fixture.componentInstance;
    fixture.detectChanges();

    comp.name = 'Testing Bulk megs';
    comp.description = 'New testing';

    // Select pending template -> shows non-APPROVED warning on Step 2 & Review
    comp.goToStep(2);
    comp.onTemplateChanged('tpl-pend-2');
    fixture.detectChanges();
    expect(comp.selectedTemplate()?.status).toBe('PENDING');

    // Switch to approved template & navigate to Review (Step 5)
    comp.onTemplateChanged('tpl-app-1');
    comp.setTemplateVariable(1, 'snapshot.displayName');
    comp.goToStep(5);
    fixture.detectChanges();

    const reviewText = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(reviewText).toContain('hello_world_promo');
    expect(reviewText).toContain('en_US');
    expect(reviewText).toContain('APPROVED');
    expect(reviewText).not.toContain('None (Draft only');

    // Navigate backward and forward -> selection preserved
    comp.goToStep(2);
    comp.goToStep(5);
    fixture.detectChanges();
    expect(comp.selectedTemplateId()).toBe('tpl-app-1');
    expect(comp.selectedTemplate()?.name).toBe('hello_world_promo');

    // Save draft -> persists templateId
    comp.saveDraft(false);
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Testing Bulk megs',
        templateId: 'tpl-app-1',
      }),
    );
  });
});
