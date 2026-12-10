import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { ContactFormComponent } from './contact-form.component';
import { ContactsApiService } from './contacts.service';

describe('ContactFormComponent', () => {
  it('validates required phone and invalid country code client-side, surfaces backend field details, and submits valid payloads', async () => {
    const createMock = vi
      .fn()
      .mockReturnValueOnce(
        throwError(
          () =>
            new HttpErrorResponse({
              status: 400,
              error: {
                success: false,
                error: {
                  code: 'VALIDATION_ERROR',
                  message: 'Request validation failed',
                  details: [
                    { field: 'email', message: 'Invalid email address', code: 'invalid_string' },
                  ],
                },
              },
            }),
        ),
      )
      .mockReturnValueOnce(
        of({
          id: 'c-1',
          tenantId: 't-1',
          phoneE164: '+919876543210',
          name: null,
          email: null,
          source: 'manual',
          consentStatus: 'UNKNOWN',
          attributes: {},
          groups: [],
          deletedAt: null,
          createdAt: '2026-12-08T00:00:00.000Z',
          updatedAt: '2026-12-08T00:00:00.000Z',
        }),
      );

    await TestBed.configureTestingModule({
      imports: [ContactFormComponent],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({}) } },
        },
        {
          provide: ContactsApiService,
          useValue: { create: createMock, update: vi.fn(), getDetails: vi.fn() },
        },
      ],
    }).compileComponents();

    const router = TestBed.inject(Router);
    const navSpy = vi.spyOn(router, 'navigate').mockResolvedValue(true);

    const fixture: ComponentFixture<ContactFormComponent> =
      TestBed.createComponent(ContactFormComponent);
    const comp = fixture.componentInstance;
    fixture.detectChanges();

    // 1. Missing phone -> client-side validation blocks request
    comp.phone = '   ';
    comp.submit();
    fixture.detectChanges();
    expect(comp.error()).toContain('Phone number is required');
    expect(createMock).not.toHaveBeenCalled();

    // 2. Invalid defaultCountryCode -> client-side validation blocks request
    comp.phone = '9876543210';
    comp.defaultCountryCode = 'IN';
    comp.submit();
    fixture.detectChanges();
    expect(comp.error()).toContain('Default country code');
    expect(createMock).not.toHaveBeenCalled();

    // 3. Backend VALIDATION_ERROR surfaces field-specific details
    comp.defaultCountryCode = '+91';
    comp.email = 'bad-email';
    comp.submit();
    fixture.detectChanges();
    expect(comp.error()).toBe('email: Invalid email address');

    // 4. Valid payload with optional name/email blank -> sends null and navigates
    comp.email = '';
    comp.name = '';
    comp.submit();
    fixture.detectChanges();
    expect(createMock).toHaveBeenLastCalledWith({
      phone: '9876543210',
      defaultCountryCode: '+91',
      name: null,
      email: null,
      source: 'manual',
    });
    expect(navSpy).toHaveBeenCalledWith(['/contacts', 'c-1']);
  });

  it('supports searching country codes, selecting Other for manual entry, and edit mode subtitle/inference', async () => {
    const getDetailsMock = vi.fn().mockReturnValue(
      of({
        contact: {
          id: 'c-2',
          tenantId: 't-1',
          phoneE164: '+447911123456',
          name: 'Alice',
          email: 'alice@example.com',
          source: 'manual',
          consentStatus: 'OPTED_IN',
          attributes: {},
          groups: [],
          deletedAt: null,
          createdAt: '2026-12-08T00:00:00.000Z',
          updatedAt: '2026-12-08T00:00:00.000Z',
        },
        recentMessages: [],
      }),
    );

    await TestBed.configureTestingModule({
      imports: [ContactFormComponent],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ contactId: 'c-2' }) } },
        },
        {
          provide: ContactsApiService,
          useValue: { create: vi.fn(), update: vi.fn(), getDetails: getDetailsMock },
        },
      ],
    }).compileComponents();

    const fixture: ComponentFixture<ContactFormComponent> =
      TestBed.createComponent(ContactFormComponent);
    const comp = fixture.componentInstance;
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('Edit Contact');
    expect(el.textContent).toContain('Update contact details');
    expect(el.textContent).not.toContain('Creating a contact sets consent to');
    expect(comp.defaultCountryCode).toBe('+44');
    expect(comp.selectedCountryBadge()).toBe('GB');

    // Open dropdown and search for UAE / 971
    comp.toggleCountryDropdown();
    fixture.detectChanges();
    comp.countrySearch.set('971');
    fixture.detectChanges();

    const options = comp.filteredCountryOptions();
    expect(options.length).toBe(1);
    expect(options[0].iso).toBe('AE');

    // Select UAE
    comp.selectCountryOption(options[0]);
    fixture.detectChanges();
    expect(comp.defaultCountryCode).toBe('+971');
    expect(comp.selectedCountryBadge()).toBe('AE');
    expect(comp.countryDropdownOpen()).toBe(false);

    // Select Other (Enter manually) and enter custom code
    comp.toggleCountryDropdown();
    comp.selectOtherCountryCode();
    fixture.detectChanges();
    expect(comp.isOtherSelected()).toBe(true);
    expect(comp.selectedCountryBadge()).toBe('Other');

    comp.defaultCountryCode = '+358';
    comp.onManualCountryCodeChange();
    expect(comp.isOtherSelected()).toBe(true);
  });
});
