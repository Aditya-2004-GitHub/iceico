export interface ParsedCsvRow {
  rowNumber: number;
  phone: string;
  name: string | null;
  email: string | null;
  attributes: Record<string, string>;
}

const MAX_IMPORT_ROWS = 2000;

function parseCsvMatrix(csvText: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  const normalized = csvText.replace(/^\uFEFF/, '');

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    const next = normalized[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentField += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentField += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentField);
      currentField = '';
    } else if (ch === '\r' && next === '\n') {
      currentRow.push(currentField);
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      currentRow.push(currentField);
      rows.push(currentRow);
      currentRow = [];
      currentField = '';
    } else {
      currentField += ch;
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    rows.push(currentRow);
  }

  return rows.filter((row) => row.some((cell) => cell.trim().length > 0));
}

export function parseContactsCsv(csvText: string): {
  headers: string[];
  rows: ParsedCsvRow[];
  exceededLimit: boolean;
} {
  const matrix = parseCsvMatrix(csvText);
  if (matrix.length === 0) {
    return { headers: [], rows: [], exceededLimit: false };
  }

  const rawHeaders = matrix[0]!.map((h) => h.trim());
  const normalizedHeaders = rawHeaders.map((h) => h.toLowerCase().replace(/[\s-]+/g, '_'));

  const phoneIdx = normalizedHeaders.findIndex((h) =>
    ['phone', 'phone_e164', 'phonenumber', 'phone_number', 'whatsapp', 'mobile'].includes(h),
  );
  const nameIdx = normalizedHeaders.findIndex((h) =>
    ['name', 'full_name', 'contact_name'].includes(h),
  );
  const emailIdx = normalizedHeaders.findIndex((h) => ['email', 'email_address'].includes(h));

  const dataRows = matrix.slice(1);
  const exceededLimit = dataRows.length > MAX_IMPORT_ROWS;
  const boundedRows = dataRows.slice(0, MAX_IMPORT_ROWS);

  const parsed: ParsedCsvRow[] = boundedRows.map((cells, idx) => {
    const phone = phoneIdx >= 0 ? (cells[phoneIdx] ?? '').trim() : '';
    const rawName = nameIdx >= 0 ? (cells[nameIdx] ?? '').trim() : '';
    const rawEmail = emailIdx >= 0 ? (cells[emailIdx] ?? '').trim() : '';
    const attributes: Record<string, string> = {};

    for (let c = 0; c < normalizedHeaders.length; c += 1) {
      if (c === phoneIdx || c === nameIdx || c === emailIdx) continue;
      const key = normalizedHeaders[c];
      const val = (cells[c] ?? '').trim();
      if (key && val) {
        attributes[key] = val;
      }
    }

    return {
      rowNumber: idx + 2,
      phone,
      name: rawName || null,
      email: rawEmail || null,
      attributes,
    };
  });

  return { headers: normalizedHeaders, rows: parsed, exceededLimit };
}

function formatPhoneForCsv(phoneE164: string): string {
  const trimmed = phoneE164.trim();
  // Insert a space after the country code (+91 9876543210) so Excel displays all digits as text
  // instead of converting the number to scientific notation (e.g. 9.17709E+11).
  if (/^\+1\d{10}$/.test(trimmed)) {
    return `+1 ${trimmed.slice(2)}`;
  }
  if (/^\+7\d{10}$/.test(trimmed)) {
    return `+7 ${trimmed.slice(2)}`;
  }
  const twoDigitCc =
    /^\+(20|27|31|33|34|39|41|44|45|46|47|48|49|52|54|55|57|60|61|62|63|64|65|66|81|82|84|86|90|91|92|94)(\d{6,})$/.exec(
      trimmed,
    );
  if (twoDigitCc) {
    return `+${twoDigitCc[1]} ${twoDigitCc[2]}`;
  }
  const intlMatch = /^\+(\d{3})(\d{6,})$/.exec(trimmed);
  if (intlMatch) {
    return `+${intlMatch[1]} ${intlMatch[2]}`;
  }
  return trimmed;
}

function formatIstTimestampForCsv(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  })
    .format(parsed)
    .replace(/\b(am|pm)\b/gi, (m) => m.toUpperCase());
}

function escapeCsvCell(value: string, guardFormula = true): string {
  let safe = value;
  if (guardFormula && /^[=+\-@\t\r]/.test(safe)) {
    safe = `'${safe}`;
  }
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function serializeContactsToCsv(
  contacts: Array<{
    phoneE164: string;
    name: string | null;
    email: string | null;
    consentStatus: string;
    source: string;
    createdAt: string;
  }>,
): string {
  const header = ['phone_e164', 'name', 'email', 'consent_status', 'source', 'created_at'].join(
    ',',
  );
  const lines = contacts.map((c) =>
    [
      escapeCsvCell(formatPhoneForCsv(c.phoneE164), false),
      escapeCsvCell(c.name ?? ''),
      escapeCsvCell(c.email ?? ''),
      escapeCsvCell(c.consentStatus),
      escapeCsvCell(c.source),
      escapeCsvCell(formatIstTimestampForCsv(c.createdAt)),
    ].join(','),
  );
  return `\uFEFF${[header, ...lines].join('\r\n')}`;
}
