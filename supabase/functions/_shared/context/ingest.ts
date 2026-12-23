// /supabase/functions/_shared/context/ingest.ts
//
// Writes verified context into the tenant-scoped lake. Two rules are enforced
// here:
//   1. Providers write facts (numbers, dates, event metadata). They never write
//      a commercial uplift: `sales_uplift_factor` stays at neutral 1.0.
//   2. Weather vintages are append-only. Re-running an ingestion within the same
//      hour is idempotent; a later run is a new, auditable vintage.
//
// This module is intentionally `any`-typed on the Supabase client: the edge
// runtime ships its own client version and the shared plan modules already use
// the same convention.

import type { CalendarEventFact, WeatherDay } from './types.ts';
import {
  fetchOpenMeteoArchive,
  fetchOpenMeteoEnsembleSpread,
  fetchOpenMeteoForecast,
} from './providers/open-meteo.ts';
import { buildLegacyWeatherRow } from './legacy-rows.ts';
import { fetchDutchSchoolHolidays, fetchOpenHolidays, generatePaydays } from './providers/holidays.ts';

const UPSERT_CHUNK = 250;

export interface WeatherIngestOptions {
  storeIds?: string[];
  forecastDays?: number;
  /** Backfill this many days of ERA5 actuals (0 disables). */
  backfillDays?: number;
}

export interface IngestResult {
  provider: string;
  rowsWritten: number;
  storesProcessed: number;
  warnings: string[];
}

interface StoreRow {
  id: string;
  name?: string;
  lat: number | null;
  lng: number | null;
  country_code: string | null;
  region_code: string | null;
}

function chunk<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

function currentVintage(): string {
  const hour = 3600000;
  return new Date(Math.floor(Date.now() / hour) * hour).toISOString();
}

function isoDate(date: Date): string {
  return date.toISOString().split('T')[0];
}

async function upsertRows(
  supabase: any,
  table: string,
  rows: object[],
  onConflict: string,
  options: { ignoreDuplicates?: boolean } = {},
): Promise<{ written: number; error: string | null }> {
  let written = 0;
  for (const batch of chunk(rows, UPSERT_CHUNK)) {
    const { error } = await supabase.from(table).upsert(batch, {
      onConflict,
      ignoreDuplicates: options.ignoreDuplicates === true,
    });
    if (error) return { written, error: String(error.message ?? error) };
    written += batch.length;
  }
  return { written, error: null };
}

async function recordHealth(
  supabase: any,
  tenantId: string,
  sourceName: string,
  category: 'WEATHER' | 'CALENDAR' | 'LOCAL_EVENTS',
  status: 'HEALTHY' | 'DEGRADED' | 'OFFLINE' | 'NOT_CONFIGURED',
  rowsWritten: number,
  error: string | null,
  freshnessSlaMinutes: number,
): Promise<void> {
  try {
    const { data: existing } = await supabase
      .from('context_source_health')
      .select('last_success_at')
      .eq('tenant_id', tenantId)
      .eq('source_name', sourceName)
      .maybeSingle();

    const now = new Date().toISOString();
    await supabase.from('context_source_health').upsert({
      tenant_id: tenantId,
      source_name: sourceName,
      category,
      status,
      last_sync_at: now,
      last_success_at: status === 'HEALTHY' ? now : existing?.last_success_at ?? null,
      rows_written: rowsWritten,
      error_count_24h: status === 'HEALTHY' ? 0 : 1,
      last_error: error,
      freshness_sla_minutes: freshnessSlaMinutes,
      updated_at: now,
    }, { onConflict: 'tenant_id,source_name' });
  } catch (healthError) {
    // Health telemetry must never break ingestion.
    console.warn('[context-ingest] health update failed:', healthError);
  }
}

async function loadStores(supabase: any, tenantId: string): Promise<StoreRow[]> {
  const { data, error } = await supabase
    .from('stores')
    .select('id, name, lat, lng, country_code, region_code')
    .eq('tenant_id', tenantId);
  if (error) throw new Error(`store lookup failed: ${error.message ?? error}`);
  return (data ?? []) as StoreRow[];
}

/**
 * Ingest Open-Meteo forecasts (16 days), ensemble spread and optionally ERA5
 * actuals for every geocoded store in the tenant.
 */
export async function ingestWeather(
  supabase: any,
  tenantId: string,
  options: WeatherIngestOptions = {},
): Promise<IngestResult> {
  const warnings: string[] = [];
  const vintageAt = currentVintage();
  const forecastDays = Math.min(16, Math.max(1, options.forecastDays ?? 16));
  const backfillDays = Math.min(730, Math.max(0, options.backfillDays ?? 0));

  let stores: StoreRow[];
  try {
    stores = await loadStores(supabase, tenantId);
  } catch (error) {
    const message = (error as Error).message;
    await recordHealth(supabase, tenantId, 'OPEN_METEO', 'WEATHER', 'OFFLINE', 0, message, 60);
    return { provider: 'OPEN_METEO', rowsWritten: 0, storesProcessed: 0, warnings: [message] };
  }

  if (options.storeIds?.length) {
    const wanted = new Set(options.storeIds);
    stores = stores.filter((store) => wanted.has(store.id));
  }

  let written = 0;
  let processed = 0;

  for (const store of stores) {
    if (store.lat === null || store.lng === null) {
      warnings.push(`Store ${store.id} has no lat/lng; weather skipped.`);
      continue;
    }
    const latitude = Number(store.lat);
    const longitude = Number(store.lng);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      warnings.push(`Store ${store.id} has invalid lat/lng; weather skipped.`);
      continue;
    }
    processed++;

    try {
      const forecast = await fetchOpenMeteoForecast({
        latitude,
        longitude,
        forecastDays,
        pastDays: 1,
      });

      let spread = new Map<string, number>();
      try {
        spread = await fetchOpenMeteoEnsembleSpread({ latitude, longitude, forecastDays });
      } catch (error) {
        warnings.push(`Ensemble spread unavailable for store ${store.id}: ${(error as Error).message}`);
      }

      const forecastRows = forecast.map((row) => ({
        tenant_id: tenantId,
        store_id: store.id,
        forecast_date: row.date,
        vintage_at: vintageAt,
        provider: 'OPEN_METEO',
        is_observed: false,
        temp_max_c: row.tempMaxC,
        temp_min_c: row.tempMinC,
        temp_avg_c: row.tempAvgC,
        apparent_temp_c: row.apparentTempC,
        humidity_pct: null,
        precipitation_mm: row.precipitationMm,
        precipitation_probability_pct: row.precipitationProbabilityPct,
        snowfall_cm: row.snowfallCm,
        wind_speed_kmh: row.windSpeedKmh,
        weather_code: row.weatherCode,
        ensemble_spread_c: spread.get(row.date) ?? null,
        raw: row,
        fetched_at: new Date().toISOString(),
      }));

      const lakeWrite = await upsertRows(
        supabase,
        'context_weather_daily',
        forecastRows,
        'tenant_id,store_id,forecast_date,vintage_at,provider',
      );
      written += lakeWrite.written;
      if (lakeWrite.error) warnings.push(`Lake write failed for store ${store.id}: ${lakeWrite.error}`);

      // Keep the legacy cache populated so existing planner code keeps working
      // during the transition. The builder omits `retail_impact_score` so a
      // business-configured override is never reset by a provider refresh.
      const legacyRows = forecast
        .filter((row: WeatherDay) => row.date >= isoDate(new Date(Date.now() - 86400000)))
        .map((row: WeatherDay) => buildLegacyWeatherRow({ tenantId, storeId: store.id, row }));
      if (legacyRows.length) {
        const legacyWrite = await upsertRows(
          supabase,
          'weather_cache',
          legacyRows,
          'tenant_id,store_id,forecast_for_date',
        );
        if (legacyWrite.error) warnings.push(`Legacy weather cache write failed for store ${store.id}: ${legacyWrite.error}`);
      }

      if (backfillDays > 0) {
        const end = isoDate(new Date(Date.now() - 6 * 86400000));
        const start = isoDate(new Date(Date.now() - backfillDays * 86400000));
        try {
          const archive = await fetchOpenMeteoArchive({ latitude, longitude, startDate: start, endDate: end });
          const archiveRows = archive.map((row) => ({
            tenant_id: tenantId,
            store_id: store.id,
            forecast_date: row.date,
            vintage_at: vintageAt,
            provider: 'ERA5_ARCHIVE',
            is_observed: true,
            temp_max_c: row.tempMaxC,
            temp_min_c: row.tempMinC,
            temp_avg_c: row.tempAvgC,
            apparent_temp_c: row.apparentTempC,
            humidity_pct: null,
            precipitation_mm: row.precipitationMm,
            precipitation_probability_pct: null,
            snowfall_cm: row.snowfallCm,
            wind_speed_kmh: row.windSpeedKmh,
            weather_code: row.weatherCode,
            ensemble_spread_c: null,
            raw: row,
            fetched_at: new Date().toISOString(),
          }));
          const archiveWrite = await upsertRows(
            supabase,
            'context_weather_daily',
            archiveRows,
            'tenant_id,store_id,forecast_date,vintage_at,provider',
          );
          written += archiveWrite.written;
          if (archiveWrite.error) warnings.push(`Archive write failed for store ${store.id}: ${archiveWrite.error}`);
        } catch (error) {
          warnings.push(`Archive backfill failed for store ${store.id}: ${(error as Error).message}`);
        }
      }
    } catch (error) {
      warnings.push(`Weather fetch failed for store ${store.id}: ${(error as Error).message}`);
    }
  }

  const status = written > 0 ? 'HEALTHY' : warnings.length ? 'DEGRADED' : 'OFFLINE';
  await recordHealth(
    supabase,
    tenantId,
    'OPEN_METEO',
    'WEATHER',
    status,
    written,
    warnings.length ? warnings.slice(0, 3).join(' | ') : null,
    60,
  );

  return { provider: 'OPEN_METEO', rowsWritten: written, storesProcessed: processed, warnings };
}

export interface HolidayIngestOptions {
  validFrom?: string;
  validTo?: string;
  includeSchool?: boolean;
  includePayday?: boolean;
}

/**
 * Ingest public and school holidays for every country a tenant operates in.
 * Dutch school holidays come from the official government feed.
 */
export async function ingestHolidays(
  supabase: any,
  tenantId: string,
  options: HolidayIngestOptions = {},
): Promise<IngestResult> {
  const warnings: string[] = [];
  const validFrom = options.validFrom ?? isoDate(new Date(Date.now() - 400 * 86400000));
  const validTo = options.validTo ?? isoDate(new Date(Date.now() + 400 * 86400000));
  const includeSchool = options.includeSchool !== false;
  const includePayday = options.includePayday !== false;

  let stores: StoreRow[];
  try {
    stores = await loadStores(supabase, tenantId);
  } catch (error) {
    return { provider: 'OPENHOLIDAYS', rowsWritten: 0, storesProcessed: 0, warnings: [(error as Error).message] };
  }

  const countries = Array.from(new Set(
    stores.map((store) => String(store.country_code ?? '').trim().toUpperCase()).filter(Boolean),
  ));
  if (!countries.length) {
    warnings.push('No store country_code values; holiday calendar skipped.');
    await recordHealth(supabase, tenantId, 'OPENHOLIDAYS', 'CALENDAR', 'NOT_CONFIGURED', 0,
      'No store country_code values', 1440);
    return { provider: 'OPENHOLIDAYS', rowsWritten: 0, storesProcessed: stores.length, warnings };
  }

  const rows: CalendarEventFact[] = [];

  for (const country of countries) {
    let publicHolidays: CalendarEventFact[] = [];
    try {
      publicHolidays = await fetchOpenHolidays({
        countryIsoCode: country,
        validFrom,
        validTo,
        kind: 'PublicHolidays',
      });
    } catch (error) {
      warnings.push(`OpenHolidays public holidays failed for ${country}: ${(error as Error).message}`);
    }
    rows.push(...publicHolidays);

    if (includeSchool) {
      let school: CalendarEventFact[] = [];
      if (country === 'NL') {
        try {
          school = await fetchDutchSchoolHolidays(validFrom, validTo);
          if (!school.length) warnings.push('The official school holiday feed returned nothing for this period.');
        } catch (error) {
          warnings.push(`Official school holiday feed failed: ${(error as Error).message}`);
        }
        const unplaced = stores.filter((s) =>
          String(s.country_code ?? '').trim().toUpperCase() === 'NL' && !String(s.region_code ?? '').trim()
        ).length;
        if (unplaced) {
          warnings.push(`${unplaced} Dutch store(s) have no region (noord, midden or zuid); regional school holidays do not apply to them.`);
        }
      }
      if (!school.length) {
        try {
          school = await fetchOpenHolidays({ countryIsoCode: country, validFrom, validTo, kind: 'SchoolHolidays' });
        } catch (error) {
          warnings.push(`School holidays unavailable for ${country}: ${(error as Error).message}`);
        }
      }
      rows.push(...school);
    }

    if (includePayday) {
      const years = Array.from(new Set([
        new Date(validFrom).getUTCFullYear(),
        new Date(validTo).getUTCFullYear(),
      ]));
      for (const year of years) {
        rows.push(...generatePaydays({ year, countryCode: country }));
      }
    }
  }

  if (!rows.length) {
    await recordHealth(supabase, tenantId, 'OPENHOLIDAYS', 'CALENDAR', 'OFFLINE', 0,
      warnings.slice(0, 3).join(' | ') || 'no calendar rows returned', 1440);
    return { provider: 'OPENHOLIDAYS', rowsWritten: 0, storesProcessed: stores.length, warnings };
  }

  const lakeRows = rows.map((row) => ({
    tenant_id: tenantId,
    event_type: row.eventType,
    scope_type: row.scopeType,
    scope_id: row.scopeId,
    event_name: row.eventName,
    start_date: row.startDate,
    end_date: row.endDate,
    importance_weight: row.importanceWeight,
    // sales_uplift_factor and is_store_closed are left out on purpose: new rows
    // get the neutral defaults and a configured value survives the next sync.
    source: row.source,
    source_event_id: row.sourceEventId ?? null,
    metadata: { country_code: row.countryCode ?? null },
    updated_at: new Date().toISOString(),
  }));

  const lakeWrite = await upsertRows(
    supabase,
    'context_calendar_events',
    lakeRows,
    'tenant_id,event_type,scope_type,scope_id,start_date,source',
  );
  if (lakeWrite.error) warnings.push(`Calendar lake write failed: ${lakeWrite.error}`);

  // Mirror public holidays into the legacy table (neutral uplift), so the
  // planner keeps working before it reads the lake.
  const legacyRows = rows
    .filter((row) => row.eventType === 'PUBLIC_HOLIDAY')
    .map((row) => {
      const countryCode = (row.countryCode ?? row.scopeId.slice(0, 2)).toUpperCase();
      return {
        tenant_id: tenantId,
        holiday_date: row.startDate,
        holiday_name: row.eventName,
        country_code: countryCode,
        region_code: row.scopeType === 'REGION' ? row.scopeId : '',
        is_retail_peak: false,
        is_store_closed: false,
        sales_uplift_factor: 1.0,
        category: 'public_holiday',
      };
    });
  if (legacyRows.length) {
    const legacyWrite = await upsertRows(
      supabase,
      'holiday_calendar',
      legacyRows,
      'tenant_id,country_code,region_code,holiday_date',
      { ignoreDuplicates: true },
    );
    if (legacyWrite.error) warnings.push(`Legacy holiday write failed: ${legacyWrite.error}`);
  }

  const status = lakeWrite.error ? 'DEGRADED' : 'HEALTHY';
  await recordHealth(
    supabase,
    tenantId,
    'OPENHOLIDAYS',
    'CALENDAR',
    status,
    lakeWrite.written,
    warnings.length ? warnings.slice(0, 3).join(' | ') : null,
    1440,
  );

  if (lakeWrite.written > 0) {
    warnings.push('Calendar rows carry neutral uplift 1.0; configure commercial uplift per event in context_calendar_events.');
  }

  return {
    provider: 'OPENHOLIDAYS',
    rowsWritten: lakeWrite.written,
    storesProcessed: stores.length,
    warnings,
  };
}
