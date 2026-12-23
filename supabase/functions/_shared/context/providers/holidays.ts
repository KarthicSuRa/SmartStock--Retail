// /supabase/functions/_shared/context/providers/holidays.ts
//
// Calendar providers.
//  - Rijksoverheid open data (CC0): official Dutch school holidays by region.
//  - OpenHolidays API (ODbL): public holidays, and school holidays outside the
//    Netherlands or when the official feed is unreachable.
//
// Nager.Date is not used: its hosted API needs a sponsorship for commercial use.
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

interface RijksoverheidSchoolYear {
  content?: Array<{
    vacations?: Array<{
      type?: string;
      regions?: Array<{ region?: string; startdate?: string; enddate?: string }>;
    }>;
  }>;
}

const DUTCH_REGIONS = new Set(['noord', 'midden', 'zuid']);

/**
 * Official feed, grouped by school year. A region row applies to stores whose
 * region_code is "noord", "midden" or "zuid" (or "NL-NOORD" and so on).
 */
export function parseDutchSchoolHolidays(
  payload: unknown,
  validFrom: string,
  validTo: string,
): CalendarEventFact[] {
  if (!Array.isArray(payload)) return [];
  const rows = new Map<string, CalendarEventFact>();

  for (const year of payload as RijksoverheidSchoolYear[]) {
    for (const block of year?.content ?? []) {
      for (const vacation of block.vacations ?? []) {
        const eventName = String(vacation.type ?? '').trim() || 'Schoolvakantie';
        for (const entry of vacation.regions ?? []) {
          const startDate = String(entry.startdate ?? '').slice(0, 10);
          const endDate = String(entry.enddate ?? '').slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) continue;
          if (endDate < validFrom || startDate > validTo) continue;

          const region = String(entry.region ?? '').trim().toLowerCase();
          const national = region === 'heel nederland';
          if (!national && !DUTCH_REGIONS.has(region)) continue;
          const scopeId = national ? 'NL' : `NL-${region.toUpperCase()}`;

          rows.set(`${scopeId}:${startDate}`, {
            eventType: 'SCHOOL_HOLIDAY',
            scopeType: national ? 'NATIONAL' : 'REGION',
            scopeId,
            countryCode: 'NL',
            eventName,
            startDate,
            endDate,
            importanceWeight: 1,
            salesUpliftFactor: 1,
            isStoreClosed: false,
            source: 'RIJKSOVERHEID',
            sourceEventId: `NL-SCHOOL-${scopeId}-${startDate}`,
          });
        }
      }
    }
  }

  return [...rows.values()];
}

export async function fetchDutchSchoolHolidays(
  validFrom: string,
  validTo: string,
  timeoutMs = 9000,
): Promise<CalendarEventFact[]> {
  const payload = await fetchJson<unknown>(
    'https://opendata.rijksoverheid.nl/v1/infotypes/schoolholidays?output=json',
    timeoutMs,
  );
  return parseDutchSchoolHolidays(payload, validFrom, validTo);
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
