// /supabase/functions/_shared/context/lake.ts
//
// Read helpers for the context lake. Queries are tolerant: if the lake has not
// been deployed yet (or a provider is not configured) the caller receives an
// empty map and can fall back to the legacy cache. Nothing is invented here.

import type { CalendarEventFact, LocalEventFact, WeatherDay } from './types.ts';
import { scopeMatchesStore, type StoreScope } from './scope.ts';

const MAX_DAYS_PER_EVENT = 60;

function iso(value: unknown): string {
  return String(value ?? '').slice(0, 10);
}

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function dateRange(from: string, to: string): string[] {
  const dates: string[] = [];
  const start = new Date(`${from}T00:00:00Z`).getTime();
  const end = new Date(`${to}T00:00:00Z`).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return dates;
  const days = Math.min(400, Math.floor((end - start) / 86400000) + 1);
  for (let i = 0; i < days; i++) dates.push(new Date(start + i * 86400000).toISOString().split('T')[0]);
  return dates;
}

/**
 * Latest forecast/observation per calendar date. Observed ground truth wins over
 * a forecast for the same date; otherwise the most recent vintage wins.
 */
export async function loadWeatherRange(
  supabase: any,
  tenantId: string,
  storeId: string,
  from: string,
  to: string,
): Promise<Map<string, WeatherDay>> {
  const result = new Map<string, WeatherDay>();
  try {
    const { data, error } = await supabase
      .from('context_weather_daily')
      .select('forecast_date, vintage_at, provider, is_observed, temp_max_c, temp_min_c, temp_avg_c, apparent_temp_c, precipitation_mm, precipitation_probability_pct, snowfall_cm, wind_speed_kmh, weather_code, ensemble_spread_c')
      .eq('tenant_id', tenantId)
      .eq('store_id', storeId)
      .gte('forecast_date', from)
      .lte('forecast_date', to)
      .order('forecast_date', { ascending: true })
      .order('vintage_at', { ascending: false })
      .limit(20000);
    if (error) return result;

    const chosen = new Map<string, WeatherDay>();
    const spread = new Map<string, number>();

    for (const row of data ?? []) {
      const date = iso(row.forecast_date);
      if (!date) continue;
      const rowSpread = num(row.ensemble_spread_c);
      if (rowSpread !== null) spread.set(date, Math.max(spread.get(date) ?? 0, rowSpread));
      if (String(row.provider ?? '').includes('ENSEMBLE')) continue;

      const candidate: WeatherDay = {
        date,
        provider: String(row.provider ?? ''),
        vintageAt: row.vintage_at ? String(row.vintage_at) : undefined,
        isObserved: row.is_observed === true,
        tempMaxC: num(row.temp_max_c),
        tempMinC: num(row.temp_min_c),
        tempAvgC: num(row.temp_avg_c),
        apparentTempC: num(row.apparent_temp_c),
        precipitationMm: num(row.precipitation_mm),
        precipitationProbabilityPct: num(row.precipitation_probability_pct),
        snowfallCm: num(row.snowfall_cm),
        windSpeedKmh: num(row.wind_speed_kmh),
        weatherCode: num(row.weather_code),
        ensembleSpreadC: rowSpread ?? num(row.ensemble_spread_c),
      };

      const existing = chosen.get(date);
      const candidateVintage = candidate.vintageAt ?? '';
      const existingVintage = existing?.vintageAt ?? '';
      const better =
        !existing ||
        (candidate.isObserved === true && existing.isObserved !== true) ||
        (candidate.isObserved === existing.isObserved && candidateVintage > existingVintage);
      if (better) chosen.set(date, candidate);
    }

    for (const [date, day] of chosen) {
      result.set(date, { ...day, ensembleSpreadC: spread.get(date) ?? day.ensembleSpreadC });
    }
  } catch (error) {
    console.warn('[context-lake] weather read failed:', (error as Error).message);
  }
  return result;
}

/** Calendar events expanded to one entry per covered date. */
export async function loadCalendarRange(
  supabase: any,
  tenantId: string,
  store: StoreScope,
  from: string,
  to: string,
): Promise<Map<string, CalendarEventFact[]>> {
  const result = new Map<string, CalendarEventFact[]>();
  try {
    const { data, error } = await supabase
      .from('context_calendar_events')
      .select('event_type, scope_type, scope_id, event_name, start_date, end_date, importance_weight, sales_uplift_factor, is_store_closed, source')
      .eq('tenant_id', tenantId)
      .lte('start_date', to)
      .gte('end_date', from)
      .order('start_date', { ascending: true })
      .limit(5000);
    if (error) return result;

    for (const row of data ?? []) {
      const event: CalendarEventFact = {
        eventType: row.event_type,
        scopeType: row.scope_type,
        scopeId: String(row.scope_id ?? ''),
        eventName: String(row.event_name ?? row.event_type),
        startDate: iso(row.start_date),
        endDate: iso(row.end_date),
        importanceWeight: Number(row.importance_weight ?? 1),
        salesUpliftFactor: Number(row.sales_uplift_factor ?? 1),
        isStoreClosed: row.is_store_closed === true,
        source: String(row.source ?? 'unknown'),
      };

      if (!scopeMatchesStore(event, store)) continue;

      const start = event.startDate < from ? from : event.startDate;
      const end = event.endDate > to ? to : event.endDate;
      const dates = dateRange(start, end).slice(0, MAX_DAYS_PER_EVENT);
      for (const date of dates) {
        const list = result.get(date) ?? [];
        list.push(event);
        result.set(date, list);
      }
    }
  } catch (error) {
    console.warn('[context-lake] calendar read failed:', (error as Error).message);
  }
  return result;
}

export async function loadLocalEventsRange(
  supabase: any,
  tenantId: string,
  storeId: string,
  from: string,
  to: string,
): Promise<Map<string, LocalEventFact[]>> {
  const result = new Map<string, LocalEventFact[]>();
  try {
    const { data, error } = await supabase
      .from('context_local_events')
      .select('event_name, venue_name, distance_km, expected_attendance, category, impact_score, sales_uplift_factor, start_time, end_time, source, source_event_id')
      .eq('tenant_id', tenantId)
      .eq('store_id', storeId)
      .gte('start_time', `${from}T00:00:00Z`)
      .lte('start_time', `${to}T23:59:59Z`)
      .limit(500);
    if (error) return result;

    for (const row of data ?? []) {
      const date = iso(row.start_time);
      if (!date) continue;
      const event: LocalEventFact = {
        eventName: String(row.event_name ?? 'Local event'),
        venueName: row.venue_name ?? null,
        distanceKm: num(row.distance_km),
        expectedAttendance: row.expected_attendance === null || row.expected_attendance === undefined
          ? null
          : Number(row.expected_attendance),
        category: row.category ?? null,
        impactScore: Number(row.impact_score ?? 0),
        salesUpliftFactor: Number(row.sales_uplift_factor ?? 1),
        startTime: String(row.start_time),
        endTime: row.end_time ? String(row.end_time) : null,
        source: String(row.source ?? 'unknown'),
        sourceEventId: String(row.source_event_id ?? ''),
      };
      const list = result.get(date) ?? [];
      list.push(event);
      result.set(date, list);
    }
  } catch (error) {
    console.warn('[context-lake] local event read failed:', (error as Error).message);
  }
  return result;
}

/** True when a tenant has any calendar data for the country (used for status). */
export async function hasCalendarForCountry(
  supabase: any,
  tenantId: string,
  countryCode: string,
): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from('context_calendar_events')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('scope_id', countryCode.toUpperCase())
      .limit(1)
      .maybeSingle();
    if (error) return false;
    return Boolean(data);
  } catch {
    return false;
  }
}
