import type { MessageTemplateDto } from '@whatsapp-saas/shared-types';

export interface TemplateParameterSlot {
  key: string;
  componentType: 'header' | 'body' | 'carousel_body';
  index: number;
  cardIndex?: number;
  label: string;
}

export interface CarouselCardDetails {
  cardIndex: number;
  headerFormat: string | null;
  bodyText: string | null;
  slots: TemplateParameterSlot[];
}

export interface ExtractedTemplateDetails {
  headerText: string | null;
  headerFormat: string | null;
  bodyText: string | null;
  slots: TemplateParameterSlot[];
  carouselCards: CarouselCardDetails[];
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
    return { headerText: null, headerFormat: null, bodyText: null, slots: [], carouselCards: [] };
  }

  let headerText: string | null = null;
  let headerFormat: string | null = null;
  let bodyText: string | null = null;
  const slots: TemplateParameterSlot[] = [];
  const carouselCards: CarouselCardDetails[] = [];

  for (const raw of template.components) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      continue;
    }
    const comp = raw as Record<string, unknown>;
    const type = typeof comp['type'] === 'string' ? comp['type'].toUpperCase() : '';
    const text = typeof comp['text'] === 'string' ? comp['text'] : '';

    if (type === 'HEADER') {
      const format = typeof comp['format'] === 'string' ? comp['format'].toUpperCase() : 'TEXT';
      headerFormat = format;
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
    } else if (type === 'CAROUSEL' && Array.isArray(comp['cards'])) {
      comp['cards'].forEach((rawCard, cardIndex) => {
        if (typeof rawCard !== 'object' || rawCard === null || Array.isArray(rawCard)) {
          return;
        }
        const card = rawCard as Record<string, unknown>;
        const cardComponents = Array.isArray(card['components']) ? card['components'] : [];
        let cardHeaderFormat: string | null = null;
        let cardBodyText: string | null = null;
        const cardSlots: TemplateParameterSlot[] = [];

        for (const rawCardComp of cardComponents) {
          if (
            typeof rawCardComp !== 'object' ||
            rawCardComp === null ||
            Array.isArray(rawCardComp)
          ) {
            continue;
          }
          const cardComp = rawCardComp as Record<string, unknown>;
          const cardCompType =
            typeof cardComp['type'] === 'string' ? cardComp['type'].toUpperCase() : '';
          const cardCompText = typeof cardComp['text'] === 'string' ? cardComp['text'] : '';

          if (cardCompType === 'HEADER') {
            cardHeaderFormat =
              typeof cardComp['format'] === 'string' ? cardComp['format'].toUpperCase() : 'TEXT';
          } else if (cardCompType === 'BODY' && cardCompText) {
            cardBodyText = cardCompText;
            for (const index of extractPlaceholderIndices(cardCompText)) {
              const slot: TemplateParameterSlot = {
                key: `carousel:${cardIndex}:body:${index}`,
                componentType: 'carousel_body',
                cardIndex,
                index,
                label: `Card ${cardIndex + 1} Variable {{${index}}}`,
              };
              cardSlots.push(slot);
              slots.push(slot);
            }
          }
        }

        carouselCards.push({
          cardIndex,
          headerFormat: cardHeaderFormat,
          bodyText: cardBodyText,
          slots: cardSlots,
        });
      });
    }
  }

  return { headerText, headerFormat, bodyText, slots, carouselCards };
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

  const carouselBodySlots = slots.filter(
    (s) => s.componentType === 'carousel_body' && typeof s.cardIndex === 'number',
  );
  if (carouselBodySlots.length > 0) {
    const byCard = new Map<number, TemplateParameterSlot[]>();
    for (const slot of carouselBodySlots) {
      const idx = slot.cardIndex!;
      const list = byCard.get(idx) ?? [];
      list.push(slot);
      byCard.set(idx, list);
    }
    const cards = Array.from(byCard.entries())
      .sort(([a], [b]) => a - b)
      .map(([cardIndex, cardSlots]) => ({
        card_index: cardIndex,
        components: [
          {
            type: 'body',
            parameters: cardSlots
              .sort((a, b) => a.index - b.index)
              .map((slot) => ({
                type: 'text',
                text: (values[slot.key] ?? '').trim(),
              })),
          },
        ],
      }));
    components.push({
      type: 'carousel',
      cards,
    });
  }

  return components.length > 0 ? components : undefined;
}
