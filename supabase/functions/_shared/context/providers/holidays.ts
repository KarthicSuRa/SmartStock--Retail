// /supabase/functions/_shared/context/providers/holidays.ts
//
// Calendar providers.
//  - OpenHolidays API: public AND school holidays, nationwide or per subdivision.
//  - Nager.Date: public holidays only; used as a fallback when OpenHolidays is
//    unreachable.
//
// Providers supply DATES. `salesUpliftFactor` is always neutral 1.0 here; a
// business user configures commercial uplift separately.

import type { CalendarEventFact } from '../types.ts';
import { fetchJson } from './http.ts';

interface OpenHolidayName {
  language?: string;
  text?: string;
}

interface OpenHolidayItem {
  id?: string;
  startDate?: string;
  endDate?: string;
  type?: string;
  name?: OpenHolidayName[];
  nationwide?: boolean;
  regionalScope?: string;
  subdivisions?: Array<{ code?: string; shortName?: string }>;
}

function pickName(name: OpenHolidayName[] | undefined, fallback: string): string {
  if (!Array.isArray(name) || !name.length) return fallback;
  const english = name.find((entry) => (entry.language ?? '').toUpperCase() === 'EN');
  return (english?.text ?? name[0]?.text ?? fallback).trim() || fallback;
}

export async function fetchOpenHolidays(options: {
  countryIsoCode: string;
  validFrom: string;
  validTo: string;
  kind: 'PublicHolidays' | 'SchoolHolidays';
  languageIsoCode?: string;
  timeoutMs?: number;
}): Promise<CalendarEventFact[]> {
  const {
    countryIsoCode,
    validFrom,
    validTo,
    kind,
    languageIsoCode = 'EN',
    timeoutMs = 9000,
  } = options;

  const params = new URLSearchParams({
    countryIsoCode: countryIsoCode.toUpperCase(),
    validFrom,
    validTo,
    languageIsoCode,
  });
  const payload = await fetchJson<OpenHolidayItem[]>(
    `https://openholidaysapi.org/${kind}?${params.toString()}`,
    timeoutMs,
  );
  if (!Array.isArray(payload)) return [];

  const eventType = kind === 'SchoolHolidays' ? 'SCHOOL_HOLIDAY' : 'PUBLIC_HOLIDAY';
  const rows: CalendarEventFact[] = [];

  for (const item of payload) {
    const startDate = String(item.startDate ?? '').slice(0, 10);
    const endDate = String(item.endDate ?? item.startDate ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) continue;

    const eventName = pickName(item.name, `${countryIsoCode} ${eventType}`);
    const nationwide = item.nationwide === true || item.regionalScope === 'National';
    const subdivisions = (item.subdivisions ?? []).filter((s) => s?.code);

    if (nationwide || subdivisions.length === 0) {
      rows.push({
        eventType,
        scopeType: 'NATIONAL',
        scopeId: countryIsoCode.toUpperCase(),
        countryCode: countryIsoCode.toUpperCase(),
        eventName,
        startDate,
        endDate,
        importanceWeight: eventType === 'PUBLIC_HOLIDAY' ? 2 : 1,
        salesUpliftFactor: 1,
        isStoreClosed: false,
        source: 'OPENHOLIDAYS',
        sourceEventId: item.id ?? `${countryIsoCode}-${eventType}-${startDate}-${eventName}`,
      });
      continue;
    }

    for (const subdivision of subdivisions) {
      const code = String(subdivision.code);
      rows.push({
        eventType,
        scopeType: 'REGION',
        scopeId: code,
        countryCode: countryIsoCode.toUpperCase(),
        eventName,
        startDate,
        endDate,
        importanceWeight: eventType === 'PUBLIC_HOLIDAY' ? 2 : 1,
        salesUpliftFactor: 1,
        isStoreClosed: false,
        source: 'OPENHOLIDAYS',
        sourceEventId: item.id ? `${item.id}:${code}` : `${countryIsoCode}-${eventType}-${startDate}-${code}`,
      });
    }
  }

  return rows;
}

interface NagerHoliday {
  date?: string;
  localName?: string;
  name?: string;
  global?: boolean;
  counties?: string[] | null;
}

/** Nager.Date fallback. Public holidays only, neutral uplift. */
export async function fetchNagerPublicHolidays(
  countryIsoCode: string,
  year: number,
  timeoutMs = 9000,
): Promise<CalendarEventFact[]> {
  const payload = await fetchJson<NagerHoliday[]>(
    `https://date.nager.at/api/v3/PublicHolidays/${year}/${countryIsoCode.toUpperCase()}`,
    timeoutMs,
  );
  if (!Array.isArray(payload)) return [];

  const rows: CalendarEventFact[] = [];
  for (const item of payload) {
    const date = String(item.date ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const eventName = item.localName ?? item.name ?? date;
    const isGlobal = item.global !== false;
    const counties = (item.counties ?? []).filter(Boolean) as string[];

    if (isGlobal || counties.length === 0) {
      rows.push({
        eventType: 'PUBLIC_HOLIDAY',
        scopeType: 'NATIONAL',
        scopeId: countryIsoCode.toUpperCase(),
        countryCode: countryIsoCode.toUpperCase(),
        eventName,
        startDate: date,
        endDate: date,
        importanceWeight: 2,
        salesUpliftFactor: 1,
        isStoreClosed: false,
        source: 'NAGER_DATE',
        sourceEventId: `${countryIsoCode}-${date}-${eventName}`,
      });
      continue;
    }

    for (const county of counties) {
      rows.push({
        eventType: 'PUBLIC_HOLIDAY',
        scopeType: 'REGION',
        scopeId: String(county).toUpperCase(),
        countryCode: countryIsoCode.toUpperCase(),
        eventName,
        startDate: date,
        endDate: date,
        importanceWeight: 2,
        salesUpliftFactor: 1,
        isStoreClosed: false,
        source: 'NAGER_DATE',
        sourceEventId: `${countryIsoCode}-${county}-${date}-${eventName}`,
      });
    }
  }
  return rows;
}

/**
 * Payday dates are a business convention, not a commercial forecast. We
 * generate the configured day (default 25th, moved back to the previous
 * business day on weekends) with neutral uplift; a tenant can override the
 * uplift later in `context_calendar_events`.
 */
export function generatePaydays(options: {
  year: number;
  countryCode: string;
  dayOfMonth?: number;
}): CalendarEventFact[] {
  const { year, countryCode, dayOfMonth = 25 } = options;
  const day = Math.min(28, Math.max(1, Math.floor(dayOfMonth)));
  const rows: CalendarEventFact[] = [];

  for (let month = 0; month < 12; month++) {
    let date = new Date(Date.UTC(year, month, day));
    while (date.getUTCDay() === 0 || date.getUTCDay() === 6) {
      date = new Date(date.getTime() - 86400000);
    }
    const iso = date.toISOString().split('T')[0];
    rows.push({
      eventType: 'PAYDAY',
      scopeType: 'NATIONAL',
      scopeId: countryCode.toUpperCase(),
      countryCode: countryCode.toUpperCase(),
      eventName: `Payday (${iso})`,
      startDate: iso,
      endDate: iso,
      importanceWeight: 1,
      salesUpliftFactor: 1,
      isStoreClosed: false,
      source: 'DERIVED_PAYDAY',
      sourceEventId: `PAYDAY-${countryCode.toUpperCase()}-${iso}`,
    });
  }
  return rows;
}
