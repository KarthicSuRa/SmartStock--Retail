// /supabase/functions/_shared/reorder-engine/context-multipliers.ts
//
// Contextual demand factors. These are CORRECTIONS, not forecasts: a missing
// or stale signal is reported as unavailable and is NOT applied. Multipliers
// are bounded so that compounding cannot produce an impossible demand spike.
//
// Resolution order:
//   1. Context lake (`context_weather_daily`, `context_calendar_events`,
//      `context_local_events`) — vintage-aware, tenant-scoped.
//   2. Legacy cache (`weather_cache`, `holiday_calendar`) — compatibility.
//   3. Neutral + explicit UNAVAILABLE/STALE status.
//
// The lake is read for a whole horizon at once by `calculateRange`, so a
// 16-day forecast costs a constant number of queries instead of one per day.

import {
  CalendarFactor,
  combineCalendarEvents,
  combineLocalEvents,
  composeMultipliers,
  LocalEventFactor,
  WeatherFactor,
  weatherMultiplier,
} from '../context/multipliers.ts';
import {
  hasCalendarForCountry,
  loadCalendarRange,
  loadLocalEventsRange,
  loadWeatherRange,
} from '../context/lake.ts';
import type { StoreScope } from '../context/scope.ts';
import type { CalendarEventFact, LocalEventFact, WeatherDay } from '../context/types.ts';

export type SignalStatus = 'APPLIED' | 'NONE' | 'UNAVAILABLE' | 'STALE' | 'DISABLED';

export interface ContextualInput {
  tenantId: string;
  storeId: string;
  materialId: string;
  forecastDate: Date;
  baseVelocity: number;
  disabledFactors?: { weather?: boolean; holiday?: boolean; promotion?: boolean };
}

export interface ContextualRangeInput {
  tenantId: string;
  storeId: string;
  materialId: string;
  dates: Date[];
  baseVelocity?: number;
  disabledFactors?: { weather?: boolean; holiday?: boolean; promotion?: boolean };
}

export interface ContextualResult {
  weatherMultiplier: number;
  holidayMultiplier: number;
  promotionMultiplier: number;
  localEventMultiplier: number;
  compositeMultiplier: number;
  reasoning: string[];
  dataQuality: {
    weather: SignalStatus;
    holiday: SignalStatus;
    promotion: SignalStatus;
    localEvent: SignalStatus;
  };
  /** Ensemble spread, when the provider supplied one. Diagnostic only. */
  weatherSpreadC?: number | null;
  weatherSensitivity?: string | null;
}

interface Factor {
  value: number;
  status: SignalStatus;
  reason: string;
}

const MAX_COMPOSITE = 3.0;
const MIN_COMPOSITE = 0.5;
const MAX_SIGNAL_AGE_DAYS = 3;
const MAX_PROMO_AGE_DAYS = 7;
const DAY_MS = 86400000;

function isoDate(date: Date): string {
  return date.toISOString().split('T')[0];
}

function iso(value: unknown): string {
  return String(value ?? '').slice(0, 10);
}

interface StoreRow {
  country_code: string | null;
  region_code: string | null;
}

interface LegacyWeatherRow {
  temp_avg_c: number | string | null;
  weather_condition: string | null;
  retail_impact_score: number | string | null;
  fetched_at?: string | null;
}

interface LegacyHolidayRow {
  sales_uplift_factor: number | string | null;
  is_store_closed: boolean | null;
  holiday_name: string | null;
}

interface LegacyPromotionRow {
  uplift_factor: number | string | null;
  synced_from_erp_at: string | null;
  promotion_name: string | null;
  store_id?: string | null;
  valid_from?: string | null;
  valid_to?: string | null;
}

export class ContextMultipliers {
  constructor(private supabase: any) {}

  async calculate(input: ContextualInput): Promise<ContextualResult> {
    const key = isoDate(input.forecastDate);
    const results = await this.calculateRange({
      tenantId: input.tenantId,
      storeId: input.storeId,
      materialId: input.materialId,
      dates: [input.forecastDate],
      baseVelocity: input.baseVelocity,
      disabledFactors: input.disabledFactors,
    });
    return results.get(key) ?? this.neutralResult('no result produced');
  }

  /**
   * Compute factors for every date in the horizon with a bounded number of
   * queries. The returned map is keyed by YYYY-MM-DD.
   */
  async calculateRange(input: ContextualRangeInput): Promise<Map<string, ContextualResult>> {
    const results = new Map<string, ContextualResult>();
    if (!input.dates.length) return results;

    const dates = input.dates.map(isoDate);
    const from = dates.reduce((a, b) => (a < b ? a : b), dates[0]);
    const to = dates.reduce((a, b) => (a > b ? a : b), dates[0]);
    const disabled = input.disabledFactors ?? {};

    const [store, categoryText] = await Promise.all([
      this.loadStore(input.tenantId, input.storeId),
      this.loadCategoryText(input.tenantId, input.materialId),
    ]);

    const [weatherMap, calendarMap, localEventMap] = await Promise.all([
      disabled.weather
        ? Promise.resolve(new Map<string, WeatherDay>())
        : loadWeatherRange(this.supabase, input.tenantId, input.storeId, from, to),
      disabled.holiday
        ? Promise.resolve(new Map<string, CalendarEventFact[]>())
        : loadCalendarRange(
          this.supabase,
          input.tenantId,
          { storeId: input.storeId, countryCode: store?.country_code ?? null, regionCode: store?.region_code ?? null },
          from,
          to,
        ),
      loadLocalEventsRange(this.supabase, input.tenantId, input.storeId, from, to),
    ]);

    const promotions = await this.loadPromotions(input.tenantId, input.storeId, input.materialId, from, to);

    // Legacy fallbacks are loaded lazily: a healthy lake means zero legacy reads.
    // Per-date fallback is capped so a 400-day history never becomes 400 queries.
    const perDateLegacyFallback = dates.length <= 40;
    const needLegacyWeather = !disabled.weather && dates.some((date) => !weatherMap.has(date));
    const legacyWeather = needLegacyWeather
      ? await this.loadLegacyWeatherRange(input.tenantId, input.storeId, from, to, dates, perDateLegacyFallback)
      : new Map<string, LegacyWeatherRow | null>();

    const needLegacyHoliday = !disabled.holiday && dates.some((date) => !(calendarMap.get(date)?.length));
    let legacyHolidays = new Map<string, LegacyHolidayRow | null>();
    let anyLegacyCalendar = false;
    if (needLegacyHoliday) {
      legacyHolidays = await this.loadLegacyHolidayRange(input.tenantId, from, to, dates, perDateLegacyFallback);
      const missing = dates.some((date) => !calendarMap.get(date)?.length && !legacyHolidays.get(date));
      if (missing) {
        anyLegacyCalendar =
          await this.anyLegacyHoliday(input.tenantId, store?.country_code ?? null) ||
          (await hasCalendarForCountry(this.supabase, input.tenantId, store?.country_code ?? ''));
      }
    }

    for (const date of dates) {
      const weather = disabled.weather
        ? { value: 1, status: 'DISABLED' as const, reason: 'Weather factor disabled for this store-material', spread: null, sensitivity: null }
        : this.resolveWeather(weatherMap.get(date), legacyWeather.get(date), categoryText);

      const holiday = disabled.holiday
        ? { value: 1, status: 'DISABLED' as const, reason: 'Holiday factor disabled for this store-material' }
        : this.resolveCalendar(calendarMap.get(date), legacyHolidays.get(date), anyLegacyCalendar);

      const promotion = disabled.promotion
        ? { value: 1, status: 'DISABLED' as const, reason: 'Promotion factor disabled for this store-material' }
        : this.resolvePromotion(promotions, date);

      const localEvent = this.resolveLocalEvent(localEventMap.get(date));

      const compositeMultiplier = composeMultipliers(
        [weather.value, holiday.value, promotion.value, localEvent.value],
        MIN_COMPOSITE,
        MAX_COMPOSITE,
      );

      const reasoning = [weather, holiday, promotion, localEvent]
        .filter((factor) => factor.status !== 'NONE')
        .map((factor) => `${factor.status}: ${factor.reason}`);

      results.set(date, {
        weatherMultiplier: Number(weather.value.toFixed(2)),
        holidayMultiplier: Number(holiday.value.toFixed(2)),
        promotionMultiplier: Number(promotion.value.toFixed(2)),
        localEventMultiplier: Number(localEvent.value.toFixed(2)),
        compositeMultiplier,
        reasoning,
        dataQuality: {
          weather: weather.status,
          holiday: holiday.status,
          promotion: promotion.status,
          localEvent: localEvent.status,
        },
        weatherSpreadC: weather.spread ?? null,
        weatherSensitivity: weather.sensitivity ?? null,
      });
    }

    return results;
  }

  private neutralResult(reason: string): ContextualResult {
    return {
      weatherMultiplier: 1,
      holidayMultiplier: 1,
      promotionMultiplier: 1,
      localEventMultiplier: 1,
      compositeMultiplier: 1,
      reasoning: [`UNAVAILABLE: ${reason}`],
      dataQuality: {
        weather: 'UNAVAILABLE',
        holiday: 'UNAVAILABLE',
        promotion: 'NONE',
        localEvent: 'NONE',
      },
      weatherSpreadC: null,
      weatherSensitivity: null,
    };
  }

  private async loadStore(tenantId: string, storeId: string): Promise<StoreRow | null> {
    try {
      const { data } = await this.supabase
        .from('stores')
        .select('country_code, region_code')
        .eq('tenant_id', tenantId)
        .eq('id', storeId)
        .maybeSingle();
      return data ?? null;
    } catch {
      return null;
    }
  }

  private async loadCategoryText(tenantId: string, materialId: string): Promise<string> {
    try {
      const { data } = await this.supabase
        .from('material_master')
        .select('category_l1, category_l2, category_l3, material_group, material_group_description, description')
        .eq('tenant_id', tenantId)
        .eq('id', materialId)
        .maybeSingle();
      if (!data) return '';
      return [
        data.category_l1,
        data.category_l2,
        data.category_l3,
        data.material_group,
        data.material_group_description,
        data.description,
      ].filter(Boolean).join(' ');
    } catch {
      return '';
    }
  }

  private resolveWeather(
    lakeDay: WeatherDay | undefined,
    legacy: LegacyWeatherRow | null | undefined,
    categoryText: string,
  ): Factor & { spread: number | null; sensitivity: string | null } {
    if (lakeDay) {
      const stale = lakeDay.isObserved !== true && lakeDay.vintageAt
        ? Date.now() - new Date(lakeDay.vintageAt).getTime() > MAX_SIGNAL_AGE_DAYS * DAY_MS
        : false;
      if (stale) {
        return {
          value: 1,
          status: 'STALE',
          reason: 'weather forecast is older than 3 days',
          spread: lakeDay.ensembleSpreadC ?? null,
          sensitivity: null,
        };
      }
      const factor: WeatherFactor = weatherMultiplier(lakeDay, categoryText);
      return {
        value: factor.value,
        status: factor.status,
        reason: factor.reason,
        spread: lakeDay.ensembleSpreadC ?? null,
        sensitivity: factor.sensitivity,
      };
    }

    if (legacy) {
      if (legacy.fetched_at && Date.now() - new Date(legacy.fetched_at).getTime() > MAX_SIGNAL_AGE_DAYS * DAY_MS) {
        return { value: 1, status: 'STALE', reason: 'weather forecast is older than 3 days', spread: null, sensitivity: null };
      }
      if (legacy.temp_avg_c === null || legacy.temp_avg_c === undefined) {
        return { value: 1, status: 'UNAVAILABLE', reason: 'weather row has no temperature', spread: null, sensitivity: null };
      }

      // Customer-configured impact wins over the temperature proxy. Supabase
      // returns NUMERIC as a string in some client versions, so parse rather
      // than trusting the JS type.
      const impact = Number(legacy.retail_impact_score ?? 0);
      if (Number.isFinite(impact) && impact !== 0) {
        const value = Math.min(MAX_COMPOSITE, Math.max(MIN_COMPOSITE, 1 + impact));
        return {
          value: Number(value.toFixed(2)),
          status: 'APPLIED',
          reason: `configured retail impact ${impact}`,
          spread: null,
          sensitivity: null,
        };
      }

      const temp = Number(legacy.temp_avg_c);
      const legacyDay: WeatherDay = {
        date: '',
        tempMaxC: null,
        tempMinC: null,
        tempAvgC: temp,
        apparentTempC: null,
        precipitationMm: null,
        precipitationProbabilityPct: null,
        snowfallCm: 0,
        windSpeedKmh: null,
        weatherCode: null,
        ensembleSpreadC: null,
      };
      const factor = weatherMultiplier(legacyDay, categoryText);
      let value = factor.value;
      if (/rain/i.test(legacy.weather_condition ?? '')) {
        value = Math.max(MIN_COMPOSITE, value - 0.1);
      }
      value = Number(value.toFixed(2));
      return {
        value,
        status: value === 1 ? 'NONE' : 'APPLIED',
        reason: value === 1 ? 'weather within neutral range' : `temperature ${temp}°C, condition ${legacy.weather_condition ?? 'UNKNOWN'}`,
        spread: null,
        sensitivity: factor.sensitivity,
      };
    }

    return {
      value: 1,
      status: 'UNAVAILABLE',
      reason: 'no verified weather forecast for this store/date',
      spread: null,
      sensitivity: null,
    };
  }

  private resolveCalendar(
    lakeEvents: CalendarEventFact[] | undefined,
    legacy: LegacyHolidayRow | null | undefined,
    anyLegacyCalendar: boolean,
  ): Factor {
    if (lakeEvents?.length) {
      const combined: CalendarFactor = combineCalendarEvents(lakeEvents);
      return { value: combined.value, status: combined.status, reason: combined.reason };
    }

    if (legacy) {
      if (legacy.is_store_closed) {
        return {
          value: 0,
          status: 'APPLIED',
          reason: `${legacy.holiday_name ?? 'holiday'}: store closed`,
        };
      }
      const uplift = Number(legacy.sales_uplift_factor ?? 1);
      return {
        value: Number(uplift.toFixed(2)),
        status: uplift === 1 ? 'NONE' : 'APPLIED',
        reason: `${legacy.holiday_name ?? 'holiday'}: configured uplift ${uplift}`,
      };
    }

    return anyLegacyCalendar
      ? { value: 1, status: 'NONE', reason: 'no holiday on this date' }
      : { value: 1, status: 'UNAVAILABLE', reason: 'no holiday calendar configured for this store' };
  }

  private resolvePromotion(promotions: LegacyPromotionRow[], date: string): Factor {
    const active = promotions.filter((promo) => this.isPromotionActiveOn(promo, date));
    if (!active.length) {
      return { value: 1, status: 'NONE', reason: 'no active promotion in the configured window' };
    }

    const verified = active.filter((promo) => {
      if (!promo.synced_from_erp_at) return false;
      return Date.now() - new Date(promo.synced_from_erp_at).getTime() <= MAX_PROMO_AGE_DAYS * DAY_MS;
    });
    if (!verified.length) {
      return {
        value: 1,
        status: 'STALE',
        reason: 'promotion rows exist but none were synced from ERP within 7 days',
      };
    }

    const best = verified.reduce((a, b) =>
      Number(b.uplift_factor ?? 1) > Number(a.uplift_factor ?? 1) ? b : a
    );
    const uplift = Number(best.uplift_factor ?? 1);
    return {
      value: Number(uplift.toFixed(2)),
      status: uplift === 1 ? 'NONE' : 'APPLIED',
      reason: `${best.promotion_name ?? 'promotion'}: verified uplift ${uplift}`,
    };
  }

  private resolveLocalEvent(events: LocalEventFact[] | undefined): Factor {
    const combined: LocalEventFactor = combineLocalEvents(events ?? []);
    return { value: combined.value, status: combined.status, reason: combined.reason };
  }

  private isPromotionActiveOn(promo: LegacyPromotionRow, date: string): boolean {
    const from = promo.valid_from ? iso(promo.valid_from) : null;
    const to = promo.valid_to ? iso(promo.valid_to) : null;
    if (from && date < from) return false;
    if (to && date > to) return false;
    return true;
  }

  private async loadPromotions(
    tenantId: string,
    storeId: string,
    materialId: string,
    from: string,
    to: string,
  ): Promise<LegacyPromotionRow[]> {
    try {
      let query = this.supabase
        .from('promotional_calendar')
        .select('uplift_factor, synced_from_erp_at, promotion_name, store_id, valid_from, valid_to')
        .eq('tenant_id', tenantId)
        .eq('material_id', materialId)
        .eq('is_active', true)
        .lte('valid_from', to)
        .gte('valid_to', from)
        .limit(500);

      // A promotion row is either store-specific or global (store_id NULL).
      // Applying a store-B promotion at store A would invent uplift. The value
      // is interpolated into a PostgREST `or` filter, so validate it first.
      if (/^[A-Za-z0-9_-]{1,64}$/.test(storeId)) {
        query = query.or(`store_id.eq.${storeId},store_id.is.null`);
      } else {
        query = query.is('store_id', null);
      }

      const { data, error } = await query;
      if (error) return [];
      return (data ?? []) as LegacyPromotionRow[];
    } catch {
      return [];
    }
  }

  private async loadLegacyWeatherRange(
    tenantId: string,
    storeId: string,
    from: string,
    to: string,
    dates: string[],
    perDateFallback: boolean,
  ): Promise<Map<string, LegacyWeatherRow | null>> {
    const map = new Map<string, LegacyWeatherRow | null>();
    try {
      const { data, error } = await this.supabase
        .from('weather_cache')
        .select('forecast_for_date, temp_avg_c, weather_condition, retail_impact_score, fetched_at')
        .eq('tenant_id', tenantId)
        .eq('store_id', storeId)
        .gte('forecast_for_date', from)
        .lte('forecast_for_date', to)
        .limit(400);
      if (!error) {
        for (const row of data ?? []) {
          map.set(iso(row.forecast_for_date), row as LegacyWeatherRow);
        }
      }
    } catch {
      // fall through to per-date reads
    }

    // Per-date fallback covers clients/mocks that only answer maybeSingle.
    if (perDateFallback) {
      for (const date of dates) {
        if (map.has(date)) continue;
        try {
          const { data } = await this.supabase
            .from('weather_cache')
            .select('temp_avg_c, weather_condition, retail_impact_score, fetched_at')
            .eq('tenant_id', tenantId)
            .eq('store_id', storeId)
            .eq('forecast_for_date', date)
            .maybeSingle();
          map.set(date, (data ?? null) as LegacyWeatherRow | null);
        } catch {
          map.set(date, null);
        }
      }
    }
    return map;
  }

  private async loadLegacyHolidayRange(
    tenantId: string,
    from: string,
    to: string,
    dates: string[],
    perDateFallback: boolean,
  ): Promise<Map<string, LegacyHolidayRow | null>> {
    const map = new Map<string, LegacyHolidayRow | null>();
    try {
      const { data, error } = await this.supabase
        .from('holiday_calendar')
        .select('holiday_date, sales_uplift_factor, is_store_closed, holiday_name')
        .eq('tenant_id', tenantId)
        .gte('holiday_date', from)
        .lte('holiday_date', to)
        .limit(400);
      if (!error) {
        for (const row of data ?? []) {
          map.set(iso(row.holiday_date), row as LegacyHolidayRow);
        }
      }
    } catch {
      // fall through
    }

    for (const date of dates) {
      if (!perDateFallback) break;
      if (map.has(date)) continue;
      try {
        const { data } = await this.supabase
          .from('holiday_calendar')
          .select('sales_uplift_factor, is_store_closed, holiday_name')
          .eq('tenant_id', tenantId)
          .eq('holiday_date', date)
          .maybeSingle();
        map.set(date, (data ?? null) as LegacyHolidayRow | null);
      } catch {
        map.set(date, null);
      }
    }
    return map;
  }

  private async anyLegacyHoliday(tenantId: string, countryCode: string | null): Promise<boolean> {
    if (!countryCode) return false;
    try {
      const { data } = await this.supabase
        .from('holiday_calendar')
        .select('id')
        .eq('tenant_id', tenantId)
        .eq('country_code', countryCode)
        .limit(1)
        .maybeSingle();
      return Boolean(data);
    } catch {
      return false;
    }
  }
}
