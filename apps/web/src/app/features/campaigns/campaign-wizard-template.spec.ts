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

  it('shows header image upload only for IMAGE-header templates, blocks materialize without image, and persists headerMediaAssetId', async () => {
    const textHeaderTpl: MessageTemplateDto = {
      id: 'tpl-text-1',
      wabaId: 'w-1',
      metaWabaId: 'meta-waba-1',
      wabaDisplayName: 'Test WABA',
      metaTemplateId: 'meta-1',
      name: 'text_hdr_promo',
      language: 'en_US',
      category: 'MARKETING',
      status: 'APPROVED',
      components: [
        { type: 'HEADER', format: 'TEXT', text: 'Welcome' },
        { type: 'BODY', text: 'Hi {{1}}' },
      ],
      providerMetadata: {},
      lastSyncedAt: '2026-12-08T00:00:00.000Z',
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    };
    const imgHeaderTpl: MessageTemplateDto = {
      ...textHeaderTpl,
      id: 'tpl-img-1',
      name: 'img_hdr_promo',
      components: [
        { type: 'HEADER', format: 'IMAGE' },
        { type: 'BODY', text: 'Hi {{1}}' },
      ],
    };

    const uploadMock = vi.fn().mockReturnValue(
      of({
        id: 'asset-hdr-1',
        mediaType: 'IMAGE',
        mimeType: 'image/png',
        originalFilename: 'banner.png',
        fileSize: 512,
        processingStatus: 'READY',
        scanStatus: 'SKIPPED',
      }),
    );
    const createMock = vi.fn().mockReturnValue(
      of({
        id: 'camp-img-1',
        tenantId: 't-1',
        name: 'Image Header Campaign',
        description: null,
        status: 'DRAFT',
        campaignType: 'BROADCAST',
        templateId: 'tpl-img-1',
        templateName: 'img_hdr_promo',
        templateLanguage: 'en_US',
        config: { headerMediaAssetId: 'asset-hdr-1' },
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

    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:http://localhost/hdr-1');
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    try {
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
            useValue: {
              create: createMock,
              update: vi.fn(),
              get: vi.fn(),
              uploadHeaderImage: uploadMock,
              getMediaContentBlob: vi.fn(),
            },
          },
          {
            provide: TemplatesApiService,
            useValue: {
              list: vi.fn().mockReturnValue(of({ items: [textHeaderTpl, imgHeaderTpl] })),
            },
          },
          {
            provide: GroupsApiService,
            useValue: { list: vi.fn().mockReturnValue(of({ items: [] })) },
          },
        ],
      }).compileComponents();

      const router = TestBed.inject(Router);
      vi.spyOn(router, 'navigate').mockResolvedValue(true);

      const fixture = TestBed.createComponent(CampaignWizardComponent);
      const comp = fixture.componentInstance;
      fixture.detectChanges();

      comp.name = 'Image Header Campaign';
      comp.goToStep(2);

      // TEXT header template -> no image upload field
      comp.onTemplateChanged('tpl-text-1');
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).querySelector('#headerImageUpload')).toBeNull();

      // IMAGE header template -> displays image upload field
      comp.onTemplateChanged('tpl-img-1');
      fixture.detectChanges();
      expect(
        (fixture.nativeElement as HTMLElement).querySelector('#headerImageUpload'),
      ).not.toBeNull();

      // Cannot materialize without uploading header image
      comp.selectedGroupIds.set(['grp-1']);
      comp.saveDraft(true);
      expect(comp.error()).toContain('Upload a header image');
      expect(createMock).not.toHaveBeenCalled();

      // Upload valid PNG -> shows preview and persists headerMediaAssetId
      const pngFile = new File(['png'], 'banner.png', { type: 'image/png' });
      comp.onHeaderImageSelected({
        target: { files: [pngFile], value: '' },
      } as unknown as Event);
      fixture.detectChanges();
      expect(uploadMock).toHaveBeenCalledWith(pngFile);
      expect(comp.headerMediaAssetId()).toBe('asset-hdr-1');
      expect((fixture.nativeElement as HTMLElement).textContent).toContain('banner.png');

      comp.saveDraft(false);
      expect(createMock).toHaveBeenCalledWith(
        expect.objectContaining({
          templateId: 'tpl-img-1',
          config: expect.objectContaining({
            headerMediaAssetId: 'asset-hdr-1',
          }),
        }),
      );

      fixture.destroy();
      expect(revokeUrlSpy).toHaveBeenCalledWith('blob:http://localhost/hdr-1');
    } finally {
      createUrlSpy.mockRestore();
      revokeUrlSpy.mockRestore();
    }
  });
});
