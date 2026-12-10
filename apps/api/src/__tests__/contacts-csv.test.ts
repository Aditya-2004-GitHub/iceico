import { describe, expect, it } from 'vitest';
import { parseContactsCsv, serializeContactsToCsv } from '../modules/contacts/contacts.csv.js';
import { normalizePhoneE164 } from '../modules/contacts/contacts.phone.js';

describe('Contacts CSV Export & Import', () => {
  it('formats E.164 phone numbers with country-code spacing and UTF-8 BOM so Excel does not use scientific notation', () => {
    const csv = serializeContactsToCsv([
      {
        phoneE164: '+917709204699',
        name: 'Monish Hedau',
        email: 'monish@gmail.com',
        consentStatus: 'OPTED_IN',
        source: 'manual',
        createdAt: '2026-12-04T05:11:08.140Z',
      },
      {
        phoneE164: '+14155551234',
        name: 'John Doe',
        email: null,
        consentStatus: 'UNKNOWN',
        source: 'csv_import',
        createdAt: '2026-12-04T04:59:29.702Z',
      },
    ]);

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('+91 7709204699');
    expect(csv).toContain('+1 4155551234');
    expect(csv).toContain('04/12/2026');

    // Re-importing exported CSV normalizes back to exact E.164
    const parsed = parseContactsCsv(csv);
    expect(parsed.rows).toHaveLength(2);
    expect(normalizePhoneE164(parsed.rows[0]!.phone)).toBe('+917709204699');
    expect(normalizePhoneE164(parsed.rows[1]!.phone)).toBe('+14155551234');
  });
});
