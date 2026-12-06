// /supabase/functions/_shared/context/providers/open-meteo.ts
//
// Open-Meteo adapters. Open-Meteo is keyless for non-commercial use and exposes
// a 16-day daily forecast, an ensemble endpoint (probability signal) and an
// ERA5 archive for point-in-time training data. Confirm the commercial plan
// before production use.

import type { WeatherDay } from '../types.ts';
import { fetchJson } from './http.ts';

const FORECAST_DAILY = [
  'temperature_2m_max',
  'temperature_2m_min',
  'temperature_2m_mean',
  'apparent_temperature_mean',
  'precipitation_sum',
  'precipitation_probability_max',
  'snowfall_sum',
  'wind_speed_10m_max',
  'weather_code',
].join(',');

const MINIMAL_FORECAST_DAILY = [
  'temperature_2m_max',
  'temperature_2m_min',
  'temperature_2m_mean',
  'precipitation_sum',
  'weather_code',
].join(',');

const ARCHIVE_DAILY = [
  'temperature_2m_max',
  'temperature_2m_min',
  'temperature_2m_mean',
  'apparent_temperature_max',
  'precipitation_sum',
  'snowfall_sum',
  'wind_speed_10m_max',
  'weather_code',
].join(',');

interface OpenMeteoResponse {
  daily?: Record<string, Array<number | null> | string[]>;
}

function numberAt(values: Array<number | null> | string[] | undefined, index: number): number | null {
  if (!values) return null;
  const raw = values[index];
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function weatherUrl(
  host: string,
  latitude: number,
  longitude: number,
  daily: string,
  extra: Record<string, string | number>,
): string {
  const params = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    daily,
    timezone: 'auto',
    temperature_unit: 'celsius',
    wind_speed_unit: 'kmh',
    precipitation_unit: 'mm',
  });
  for (const [key, value] of Object.entries(extra)) params.set(key, String(value));
  return `https://${host}/v1/${host.startsWith('archive') ? 'archive' : 'forecast'}?${params.toString()}`;
}

function parseDaily(payload: OpenMeteoResponse, provider: string): WeatherDay[] {
  const daily = payload.daily;
  const dates = daily?.time as string[] | undefined;
  if (!daily || !Array.isArray(dates)) return [];

  const rows: WeatherDay[] = [];
  for (let i = 0; i < dates.length; i++) {
    const date = String(dates[i]).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    rows.push({
      date,
      provider,
      isObserved: provider === 'ERA5_ARCHIVE',
      tempMaxC: numberAt(daily.temperature_2m_max, i),
      tempMinC: numberAt(daily.temperature_2m_min, i),
      tempAvgC: numberAt(daily.temperature_2m_mean, i),
      apparentTempC: numberAt(daily.apparent_temperature_mean ?? daily.apparent_temperature_max, i),
      precipitationMm: numberAt(daily.precipitation_sum, i),
      precipitationProbabilityPct: numberAt(daily.precipitation_probability_max, i),
      snowfallCm: numberAt(daily.snowfall_sum, i),
      windSpeedKmh: numberAt(daily.wind_speed_10m_max, i),
      weatherCode: numberAt(daily.weather_code, i),
      ensembleSpreadC: null,
    });
  }
  return rows;
}

export interface OpenMeteoForecastOptions {
  latitude: number;
  longitude: number;
  forecastDays?: number;
  /** Include recent past days (observed) in the same response. */
  pastDays?: number;
  timeoutMs?: number;
}

/** 16-day daily forecast, with a reduced-variable retry for API changes. */
export async function fetchOpenMeteoForecast(options: OpenMeteoForecastOptions): Promise<WeatherDay[]> {
  const { latitude, longitude, forecastDays = 16, pastDays = 1, timeoutMs = 8000 } = options;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
    throw new Error('latitude/longitude must be finite numbers');
  }

  const base = { forecast_days: Math.min(16, Math.max(1, forecastDays)), past_days: Math.max(0, pastDays) };
  try {
    const payload = await fetchJson<OpenMeteoResponse>(
      weatherUrl('api.open-meteo.com', latitude, longitude, FORECAST_DAILY, base),
      timeoutMs,
    );
    return parseDaily({ daily: payload.daily ?? {} }, 'OPEN_METEO');
  } catch {
    const payload = await fetchJson<OpenMeteoResponse>(
      weatherUrl('api.open-meteo.com', latitude, longitude, MINIMAL_FORECAST_DAILY, base),
      timeoutMs,
    );
    return parseDaily({ daily: payload.daily ?? {} }, 'OPEN_METEO');
  }
}

/** ERA5 archive (ground truth). There is a ~5 day publication lag. */
export async function fetchOpenMeteoArchive(options: {
  latitude: number;
  longitude: number;
  startDate: string;
  endDate: string;
  timeoutMs?: number;
}): Promise<WeatherDay[]> {
  const { latitude, longitude, startDate, endDate, timeoutMs = 12000 } = options;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    throw new Error('startDate/endDate must be YYYY-MM-DD');
  }

  const params = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    start_date: startDate,
    end_date: endDate,
    daily: ARCHIVE_DAILY,
    timezone: 'auto',
    temperature_unit: 'celsius',
    wind_speed_unit: 'kmh',
    precipitation_unit: 'mm',
  });
  const payload = await fetchJson<OpenMeteoResponse>(
    `https://archive-api.open-meteo.com/v1/archive?${params.toString()}`,
    timeoutMs,
  );
  return parseDaily({ daily: payload.daily ?? {} }, 'ERA5_ARCHIVE');
}

/**
 * Standard deviation of daily mean temperature across ensemble members.
 * A wider spread means the demand impact is more uncertain, which the planner
 * can report without inventing a multiplier.
 */
export async function fetchOpenMeteoEnsembleSpread(options: {
  latitude: number;
  longitude: number;
  forecastDays?: number;
  timeoutMs?: number;
}): Promise<Map<string, number>> {
  const { latitude, longitude, forecastDays = 16, timeoutMs = 10000 } = options;
  const params = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    daily: 'temperature_2m_mean',
    models: 'ecmwf_ifs025',
    forecast_days: String(Math.min(16, Math.max(1, forecastDays))),
    timezone: 'auto',
  });
  const payload = await fetchJson<OpenMeteoResponse>(
    `https://ensemble-api.open-meteo.com/v1/ensemble?${params.toString()}`,
    timeoutMs,
  );

  const daily = payload.daily ?? {};
  const dates = daily.time as string[] | undefined;
  if (!Array.isArray(dates)) return new Map();

  const memberKeys = Object.keys(daily).filter((key) => key.startsWith('temperature_2m_mean'));
  if (!memberKeys.length) return new Map();

  const spread = new Map<string, number>();
  for (let i = 0; i < dates.length; i++) {
    const values = memberKeys
      .map((key) => numberAt(daily[key], i))
      .filter((value): value is number => value !== null && Number.isFinite(value));
    if (values.length < 2) continue;
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
    spread.set(String(dates[i]).slice(0, 10), Number(Math.sqrt(variance).toFixed(2)));
  }
  return spread;
}

export function weatherCodeToCondition(code: number | null): string {
  if (code === null || !Number.isFinite(code)) return 'UNKNOWN';
  if (code === 0) return 'Clear';
  if (code <= 3) return 'Clouds';
  if (code <= 48) return 'Fog';
  if (code <= 57) return 'Drizzle';
  if (code <= 67) return 'Rain';
  if (code <= 77) return 'Snow';
  if (code <= 82) return 'Rain';
  if (code <= 86) return 'Snow';
  return 'Thunderstorm';
}
