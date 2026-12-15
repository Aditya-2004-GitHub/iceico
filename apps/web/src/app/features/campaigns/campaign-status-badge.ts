import type {
  CampaignExclusionReasonDto,
  CampaignMaterializationStatusDto,
  CampaignStatusDto,
  MessageTemplateDto,
} from '@whatsapp-saas/shared-types';

export interface ParsedTemplatePreview {
  headerText: string | null;
  headerFormat: string | null;
  bodyText: string | null;
  footerText: string | null;
  variableIndices: number[];
  unsupportedButtonsOrMedia: boolean;
}

export function campaignStatusBadgeClass(status: CampaignStatusDto): string {
  switch (status) {
    case 'DRAFT':
      return 'bg-secondary';
    case 'SCHEDULED':
      return 'bg-info text-dark';
    case 'QUEUED':
    case 'RUNNING':
      return 'bg-primary';
    case 'PAUSED':
      return 'bg-warning text-dark';
    case 'COMPLETED':
      return 'bg-success';
    case 'CANCELLED':
      return 'bg-dark';
    case 'FAILED':
      return 'bg-danger';
  }
}

export function materializationBadgeClass(status: CampaignMaterializationStatusDto): string {
  switch (status) {
    case 'NOT_STARTED':
      return 'bg-secondary';
    case 'IN_PROGRESS':
      return 'bg-info text-dark';
    case 'COMPLETED':
      return 'bg-success';
    case 'FAILED':
      return 'bg-danger';
  }
}

export function exclusionReasonLabel(reason: CampaignExclusionReasonDto): string {
  switch (reason) {
    case 'INVALID_PHONE':
      return 'Invalid E.164 Phone';
    case 'ARCHIVED_CONTACT':
      return 'Archived Contact';
    case 'CONSENT_OPTED_OUT':
      return 'Marketing Opt-Out';
    case 'CONSENT_UNKNOWN':
      return 'Unknown Marketing Consent';
  }
}

export function formatUtcIsoToLocalDateTimeInput(iso: string | null | undefined): string {
  if (!iso) {
    return '';
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const pad = (value: number): string => String(value).padStart(2, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

export function parseLocalDateTimeInputToUtcIso(
  localValue: string | null | undefined,
): string | null {
  if (!localValue) {
    return null;
  }
  const trimmed = localValue.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString();
}

export function parseTemplatePreview(
  template: MessageTemplateDto | null | undefined,
): ParsedTemplatePreview {
  if (!template || !Array.isArray(template.components)) {
    return {
      headerText: null,
      headerFormat: null,
      bodyText: null,
      footerText: null,
      variableIndices: [],
      unsupportedButtonsOrMedia: false,
    };
  }

  let headerText: string | null = null;
  let headerFormat: string | null = null;
  let bodyText: string | null = null;
  let footerText: string | null = null;
  let unsupportedButtonsOrMedia = false;
  const variableSet = new Set<number>();

  const collectVariables = (text: string): void => {
    const matches = text.matchAll(/\{\{(\d+)\}\}/g);
    for (const match of matches) {
      const idx = Number(match[1]);
      if (Number.isInteger(idx) && idx > 0) {
        variableSet.add(idx);
      }
    }
  };

  for (const raw of template.components) {
    if (typeof raw !== 'object' || raw === null) continue;
    const comp = raw as Record<string, unknown>;
    const type = typeof comp['type'] === 'string' ? comp['type'].toUpperCase() : '';
    const text = typeof comp['text'] === 'string' ? comp['text'] : null;

    if (type === 'HEADER') {
      headerFormat = typeof comp['format'] === 'string' ? comp['format'].toUpperCase() : 'TEXT';
      if (headerFormat === 'TEXT' && text) {
        headerText = text;
        collectVariables(text);
      } else if (headerFormat !== 'TEXT' && headerFormat !== 'IMAGE') {
        unsupportedButtonsOrMedia = true;
      }
    } else if (type === 'BODY' && text) {
      bodyText = text;
      collectVariables(text);
    } else if (type === 'FOOTER' && text) {
      footerText = text;
    } else if (type === 'BUTTONS') {
      unsupportedButtonsOrMedia = true;
    }
  }

  return {
    headerText,
    headerFormat,
    bodyText,
    footerText,
    variableIndices: [...variableSet].sort((a, b) => a - b),
    unsupportedButtonsOrMedia,
  };
}
