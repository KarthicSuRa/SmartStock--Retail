// /supabase/functions/_shared/context/types.ts
//
// Vendor-neutral types for the context lake. These are deliberately plain
// records (not classes) so they can be produced by any provider adapter and
// unit-tested without a database or network.

export type WeatherProvider =
  | 'OPEN_METEO'
  | 'OPEN_METEO_ENSEMBLE'
  | 'ERA5_ARCHIVE'
  | 'OPENWEATHER';

export interface WeatherDay {
  /** Local calendar date at the store, YYYY-MM-DD. */
  date: string;
  provider?: string;
  vintageAt?: string;
  isObserved?: boolean;
  tempMaxC: number | null;
  tempMinC: number | null;
  tempAvgC: number | null;
  apparentTempC: number | null;
  precipitationMm: number | null;
  precipitationProbabilityPct: number | null;
  snowfallCm: number | null;
  windSpeedKmh: number | null;
  weatherCode: number | null;
  /** Standard deviation of ensemble members, when available. */
  ensembleSpreadC: number | null;
}

export type CalendarEventType =
  | 'PUBLIC_HOLIDAY'
  | 'SCHOOL_HOLIDAY'
  | 'PAYDAY'
  | 'RETAIL_SEASON';

export type CalendarScopeType = 'NATIONAL' | 'REGION' | 'STORE';

export interface CalendarEventFact {
  eventType: CalendarEventType;
  scopeType: CalendarScopeType;
  scopeId: string;
  /** ISO country code, when the provider knows it. */
  countryCode?: string;
  eventName: string;
  startDate: string;
  endDate: string;
  importanceWeight: number;
  /** Business-configured uplift. 1.0 means neutral/unknown. */
  salesUpliftFactor: number;
  isStoreClosed: boolean;
  source: string;
  sourceEventId?: string | null;
}

export interface LocalEventFact {
  eventName: string;
  venueName: string | null;
  distanceKm: number | null;
  expectedAttendance: number | null;
  category: string | null;
  /** Provider traffic impact 0..1. Not a commercial uplift. */
  impactScore: number;
  /** Business-configured uplift. 1.0 means neutral. */
  salesUpliftFactor: number;
  startTime: string;
  endTime: string | null;
  source: string;
  sourceEventId: string;
}

export interface SourceHealthUpdate {
  sourceName: string;
  category: 'WEATHER' | 'CALENDAR' | 'LOCAL_EVENTS';
  status: 'HEALTHY' | 'DEGRADED' | 'OFFLINE' | 'NOT_CONFIGURED';
  rowsWritten: number;
  error?: string | null;
  freshnessSlaMinutes?: number;
}
