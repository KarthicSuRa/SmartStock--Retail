// /supabase/functions/_shared/context/legacy-rows.ts
//
// Builders for the legacy compatibility tables. They are pure so a test can
// prove what is (and is not) written.
//
// IMPORTANT: `retail_impact_score` is deliberately absent. It is a
// business-configured override on `weather_cache`; re-ingesting provider data
// must not reset it to NULL.

import type { WeatherDay } from './types.ts';
import { weatherCodeToCondition } from './providers/open-meteo.ts';

export interface LegacyWeatherRow {
  tenant_id: string;
  store_id: string;
  forecast_for_date: string;
  temp_max_c: number | null;
  temp_min_c: number | null;
  temp_avg_c: number | null;
  humidity_pct: number | null;
  precipitation_mm: number | null;
  weather_condition: string;
  raw_api_response: WeatherDay;
  fetched_at: string;
}

export function buildLegacyWeatherRow(input: {
  tenantId: string;
  storeId: string;
  row: WeatherDay;
  fetchedAt?: string;
}): LegacyWeatherRow {
  return {
    tenant_id: input.tenantId,
    store_id: input.storeId,
    forecast_for_date: input.row.date,
    temp_max_c: input.row.tempMaxC,
    temp_min_c: input.row.tempMinC,
    temp_avg_c: input.row.tempAvgC,
    humidity_pct: null,
    precipitation_mm: input.row.precipitationMm,
    weather_condition: weatherCodeToCondition(input.row.weatherCode),
    raw_api_response: input.row,
    fetched_at: input.fetchedAt ?? new Date().toISOString(),
  };
}
