import { Pipe, PipeTransform } from '@angular/core';

const IST_TIMEZONE = 'Asia/Kolkata';

const dateFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: IST_TIMEZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

const dateTimeFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: IST_TIMEZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: true,
});

const timeFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: IST_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: true,
});

const inrFormatter = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 2,
});

export function formatIstDate(
  value: string | number | Date | null | undefined,
  mode: 'date' | 'datetime' | 'time' = 'date',
): string {
  if (value === null || value === undefined || value === '') {
    return '—';
  }
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return String(value);
  }
  if (mode === 'time') {
    return timeFormatter.format(parsed).toUpperCase();
  }
  if (mode === 'datetime') {
    return dateTimeFormatter.format(parsed).replace(/\b(am|pm)\b/gi, (m) => m.toUpperCase());
  }
  return dateFormatter.format(parsed);
}

export function formatInrAmount(amountInRupees: number): string {
  return inrFormatter.format(amountInRupees);
}

@Pipe({
  name: 'istDate',
  standalone: true,
})
export class IstDatePipe implements PipeTransform {
  transform(
    value: string | number | Date | null | undefined,
    mode: 'date' | 'datetime' | 'time' = 'date',
  ): string {
    return formatIstDate(value, mode);
  }
}
