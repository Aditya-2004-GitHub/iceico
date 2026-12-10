import { describe, expect, it, vi } from 'vitest';
import type { DatabaseService } from '@whatsapp-saas/database';
import { ContactsRepository } from '../modules/contacts/contacts.repository.js';
import { bulkRecordConsentSchema } from '../modules/contacts/contacts.schema.js';

describe('Contacts Bulk Consent', () => {
  it('validates bulkRecordConsentSchema', () => {
    expect(() =>
      bulkRecordConsentSchema.parse({
        contactIds: [],
        status: 'OPTED_IN',
      }),
    ).toThrow();

    const parsed = bulkRecordConsentSchema.parse({
      contactIds: ['11111111-1111-4111-8111-111111111111'],
      status: 'OPTED_IN',
    });
    expect(parsed.purpose).toBe('whatsapp_marketing');
    expect(parsed.source).toBe('manual_bulk');
  });

  it('updates multiple contacts and creates consent & audit records in one transaction', async () => {
    const tenantId = '11111111-1111-4111-8111-111111111111';
    const userId = '22222222-2222-4222-8222-222222222222';
    const c1 = '33333333-3333-4333-8333-333333333333';
    const c2 = '44444444-4444-4444-8444-444444444444';

    const tx = {
      contact: {
        findMany: vi.fn().mockResolvedValue([{ id: c1 }, { id: c2 }]),
        updateMany: vi.fn().mockResolvedValue({ count: 2 }),
      },
      consentRecord: { createMany: vi.fn().mockResolvedValue({ count: 2 }) },
      auditLog: { create: vi.fn().mockResolvedValue({ id: 'aud-1' }) },
    };

    const db = {
      withTenantAndUserContext: vi.fn(
        async (_tid: string, _uid: string, fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      ),
    } as unknown as DatabaseService;

    const repo = new ContactsRepository(db);
    const result = await repo.bulkRecordConsent(
      tenantId,
      userId,
      {
        contactIds: [c1, c2, c1],
        status: 'OPTED_IN',
        purpose: 'whatsapp_marketing',
        source: 'contacts_list_bulk',
      },
      '127.0.0.1',
    );

    expect(result).toEqual({ updatedCount: 2, status: 'OPTED_IN' });
    expect(tx.consentRecord.createMany).toHaveBeenCalledTimes(1);
    expect(tx.contact.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId, id: { in: [c1, c2] } },
        data: expect.objectContaining({ consentStatus: 'OPTED_IN' }),
      }),
    );
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
  });
});
