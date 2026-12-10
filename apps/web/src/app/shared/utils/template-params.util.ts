import type { MessageTemplateDto } from '@whatsapp-saas/shared-types';

export interface TemplateParameterSlot {
  key: string;
  componentType: 'header' | 'body';
  index: number;
  label: string;
}

export interface ExtractedTemplateDetails {
  headerText: string | null;
  bodyText: string | null;
  slots: TemplateParameterSlot[];
}

function extractPlaceholderIndices(text: string): number[] {
  const indices = new Set<number>();
  const regex = /\{\{(\d+)\}\}/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const idx = Number(match[1]);
    if (Number.isInteger(idx) && idx > 0) {
      indices.add(idx);
    }
  }
  return Array.from(indices).sort((a, b) => a - b);
}

export function extractTemplateParameterSlots(
  template: Pick<MessageTemplateDto, 'components'> | null | undefined,
): ExtractedTemplateDetails {
  if (!template || !Array.isArray(template.components)) {
    return { headerText: null, bodyText: null, slots: [] };
  }

  let headerText: string | null = null;
  let bodyText: string | null = null;
  const slots: TemplateParameterSlot[] = [];

  for (const raw of template.components) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      continue;
    }
    const comp = raw as Record<string, unknown>;
    const type = typeof comp['type'] === 'string' ? comp['type'].toUpperCase() : '';
    const text = typeof comp['text'] === 'string' ? comp['text'] : '';

    if (type === 'HEADER') {
      const format = typeof comp['format'] === 'string' ? comp['format'].toUpperCase() : 'TEXT';
      if (format === 'TEXT' && text) {
        headerText = text;
        for (const index of extractPlaceholderIndices(text)) {
          slots.push({
            key: `header:${index}`,
            componentType: 'header',
            index,
            label: `Header {{${index}}}`,
          });
        }
      }
    } else if (type === 'BODY' && text) {
      bodyText = text;
      for (const index of extractPlaceholderIndices(text)) {
        slots.push({
          key: `body:${index}`,
          componentType: 'body',
          index,
          label: `Variable {{${index}}}`,
        });
      }
    }
  }

  return { headerText, bodyText, slots };
}

export function buildTemplateSendComponents(
  slots: ReadonlyArray<TemplateParameterSlot>,
  values: Readonly<Record<string, string>>,
): Array<Record<string, unknown>> | undefined {
  if (slots.length === 0) {
    return undefined;
  }

  const headerSlots = slots
    .filter((s) => s.componentType === 'header')
    .sort((a, b) => a.index - b.index);
  const bodySlots = slots
    .filter((s) => s.componentType === 'body')
    .sort((a, b) => a.index - b.index);

  const components: Array<Record<string, unknown>> = [];

  if (headerSlots.length > 0) {
    components.push({
      type: 'header',
      parameters: headerSlots.map((slot) => ({
        type: 'text',
        text: (values[slot.key] ?? '').trim(),
      })),
    });
  }

  if (bodySlots.length > 0) {
    components.push({
      type: 'body',
      parameters: bodySlots.map((slot) => ({
        type: 'text',
        text: (values[slot.key] ?? '').trim(),
      })),
    });
  }

  return components;
}
