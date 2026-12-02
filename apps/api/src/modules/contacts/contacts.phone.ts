const E164_REGEX = /^\+[1-9]\d{6,14}$/;

/**
 * Normalizes a phone number into strict E.164 format (`+<country><subscriber>`).
 * Returns `null` if the input cannot be normalized to a valid 7-15 digit E.164 number.
 */
export function normalizePhoneE164(raw: string, defaultCountryCode?: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }

  let cleaned = raw.trim().replace(/[\s\-().]/g, '');
  if (!cleaned) {
    return null;
  }

  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }

  if (!cleaned.startsWith('+')) {
    const cc = defaultCountryCode?.trim().replace(/[^\d]/g, '') ?? '';
    if (!cc) {
      return null;
    }
    const local = cleaned.replace(/^0+/, '');
    if (!local) {
      return null;
    }
    cleaned = `+${cc}${local}`;
  }

  if (!E164_REGEX.test(cleaned)) {
    return null;
  }

  return cleaned;
}
