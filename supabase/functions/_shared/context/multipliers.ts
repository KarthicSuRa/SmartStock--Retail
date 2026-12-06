// /supabase/functions/_shared/context/multipliers.ts
//
// Pure context math. Nothing here reads a database or a clock, which makes the
// rules testable and keeps the caller responsible for freshness (a stale signal
// must be rejected by the caller, not silently used here).
//
// Honesty rule: a provider never supplies commercial uplift. Calendar/local
// events carry a business-configured `salesUpliftFactor` that defaults to 1.0
// and is reported as neutral. Weather is an explicit, bounded proxy based on
// temperature/precipitation, differentiated by category.

import type {
  CalendarEventFact,
  LocalEventFact,
  WeatherDay,
} from './types.ts';

export type TemperatureSensitivity = 'HIGH' | 'MEDIUM' | 'LOW' | 'INVERSE';
export type FactorStatus = 'APPLIED' | 'NONE' | 'UNAVAILABLE' | 'STALE';

const HIGH_SENSITIVITY = /(beverage|drink|water|juice|soda|cola|lemonade|smoothie|beer|cider|ice ?cream|gelato|frozen|refresh|popsicle)/i;
const INVERSE_SENSITIVITY = /(soup|hot ?drink|coffee|tea|cocoa|chocolate|thermal|heater|blanket|winter)/i;
const RAIN_SENSITIVITY = /(umbrella|raincoat|rain ?gear|poncho|wellington|waterproof)/i;

const SENSITIVITY_VALUE: Record<TemperatureSensitivity, number> = {
  HIGH: 1,
  MEDIUM: 0.5,
  LOW: 0.25,
  INVERSE: -1,
};

const MIN_MULTIPLIER = 0.7;
const MAX_MULTIPLIER = 1.4;
// Business-configured calendar/local uplift may exceed the weather band; the
// composite multiplier (0.5-3.0) remains the final guard.
const MAX_EVENT_UPLIFT = 3;
const COMFORT_TEMP_C = 18;
const TEMP_RANGE_C = 12;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function round2(value: number): number {
  return Number(value.toFixed(2));
}

export function classifyTemperatureSensitivity(categoryText: string | null | undefined): TemperatureSensitivity {
  const text = String(categoryText ?? '');
  if (RAIN_SENSITIVITY.test(text)) return 'MEDIUM';
  if (INVERSE_SENSITIVITY.test(text)) return 'INVERSE';
  if (HIGH_SENSITIVITY.test(text)) return 'HIGH';
  return 'MEDIUM';
}

export function isRainCode(code: number | null): boolean {
  if (code === null || !Number.isFinite(code)) return false;
  return (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || (code >= 95 && code <= 99);
}

export function isSnowCode(code: number | null): boolean {
  if (code === null || !Number.isFinite(code)) return false;
  return (code >= 71 && code <= 77) || code === 85 || code === 86;
}

export function isRain(day: WeatherDay): boolean {
  if (isRainCode(day.weatherCode)) return true;
  return (day.precipitationProbabilityPct ?? 0) >= 40 || (day.precipitationMm ?? 0) >= 1;
}

export function isSnow(day: WeatherDay): boolean {
  if (isSnowCode(day.weatherCode)) return true;
  return (day.snowfallCm ?? 0) >= 1;
}

export interface WeatherFactor {
  value: number;
  status: FactorStatus;
  reason: string;
  sensitivity: TemperatureSensitivity | null;
}

/**
 * Category-aware weather response. When the category is unknown we keep the
 * original, conservative temperature bands instead of pretending to know the
 * SKU's sensitivity. That also preserves the planner's historical behaviour
 * for tenants that have not enriched their master data.
 */
export function weatherMultiplier(day: WeatherDay, categoryText?: string | null): WeatherFactor {
  const temp = day.tempAvgC;
  if (temp === null || temp === undefined || !Number.isFinite(Number(temp))) {
    return { value: 1, status: 'UNAVAILABLE', reason: 'weather row has no temperature', sensitivity: null };
  }

  const category = String(categoryText ?? '').trim();
  const knownCategory = category.length > 0;
  if (!knownCategory) {
    let value = 1;
    if (temp > 24) value = 1.3;
    else if (temp > 20) value = 1.15;
    else if (temp < 5) value = 0.85;
    if (isRain(day)) value = Math.max(MIN_MULTIPLIER, value - 0.1);
    if (isSnow(day)) value = Math.max(MIN_MULTIPLIER, value - 0.1);
    const rounded = round2(clamp(value, MIN_MULTIPLIER, MAX_MULTIPLIER));
    return {
      value: rounded,
      status: rounded === 1 ? 'NONE' : 'APPLIED',
      reason: rounded === 1
        ? 'weather within neutral range'
        : `temperature ${temp}°C (no category sensitivity configured)`,
      sensitivity: null,
    };
  }

  const sensitivity = classifyTemperatureSensitivity(category);
  const weight = SENSITIVITY_VALUE[sensitivity];
  const tempDelta = clamp((temp - COMFORT_TEMP_C) / TEMP_RANGE_C, -1, 1);

  // Up to ±20% at HIGH sensitivity, smaller for MEDIUM/LOW, inverted for
  // winter categories.
  let value = 1 + tempDelta * 0.2 * weight;

  if (isRain(day)) {
    if (RAIN_SENSITIVITY.test(category)) value += 0.15;
    else value += weight < 0 ? 0.06 : -0.05 * Math.abs(weight);
  }
  if (isSnow(day)) {
    value += weight < 0 ? 0.12 : -0.08 * Math.abs(weight);
  }

  const rounded = round2(clamp(value, MIN_MULTIPLIER, MAX_MULTIPLIER));
  const parts = [`temperature ${round2(temp)}°C`, `${sensitivity.toLowerCase()} sensitivity`];
  if (isRain(day)) parts.push('rain');
  if (isSnow(day)) parts.push('snow');
  return {
    value: rounded,
    status: rounded === 1 ? 'NONE' : 'APPLIED',
    reason: rounded === 1 ? 'weather within neutral range' : parts.join(', '),
    sensitivity,
  };
}

export interface CalendarFactor {
  value: number;
  status: FactorStatus;
  reason: string;
  event: CalendarEventFact | null;
}

/**
 * Calendar events are combined by taking the single strongest configured
 * uplift, not by multiplying them. A public holiday inside a school holiday is
 * one demand event, not two compounded ones.
 */
export function combineCalendarEvents(events: CalendarEventFact[]): CalendarFactor {
  if (!events.length) {
    return { value: 1, status: 'NONE', reason: 'no calendar event on this date', event: null };
  }

  const closed = events.find((e) => e.isStoreClosed);
  if (closed) {
    return {
      value: 0,
      status: 'APPLIED',
      reason: `${closed.eventName}: store closed`,
      event: closed,
    };
  }

  let strongest: CalendarEventFact | null = null;
  let strongestDeviation = 0;
  for (const event of events) {
    const uplift = Number(event.salesUpliftFactor ?? 1);
    if (!Number.isFinite(uplift)) continue;
    const deviation = Math.abs(uplift - 1);
    if (deviation > strongestDeviation) {
      strongest = event;
      strongestDeviation = deviation;
    }
  }

  if (!strongest || strongestDeviation < 1e-9) {
    const names = events.map((e) => e.eventName).slice(0, 3).join(', ');
    return {
      value: 1,
      status: 'NONE',
      reason: `${events.length} event(s) with no configured uplift: ${names}`,
      event: events[0] ?? null,
    };
  }

  const value = round2(clamp(Number(strongest.salesUpliftFactor), 0, MAX_EVENT_UPLIFT));
  return {
    value,
    status: 'APPLIED',
    reason: `${strongest.eventName}: configured uplift ${value}`,
    event: strongest,
  };
}

export interface LocalEventFactor {
  value: number;
  status: FactorStatus;
  reason: string;
  event: LocalEventFact | null;
}

export function combineLocalEvents(events: LocalEventFact[]): LocalEventFactor {
  if (!events.length) {
    return { value: 1, status: 'NONE', reason: 'no local event near this store/date', event: null };
  }

  let strongest: LocalEventFact | null = null;
  let strongestDeviation = 0;
  for (const event of events) {
    const uplift = Number(event.salesUpliftFactor ?? 1);
    if (!Number.isFinite(uplift)) continue;
    const deviation = Math.abs(uplift - 1);
    if (deviation > strongestDeviation) {
      strongest = event;
      strongestDeviation = deviation;
    }
  }

  if (!strongest || strongestDeviation < 1e-9) {
    return {
      value: 1,
      status: 'NONE',
      reason: `${events.length} local event(s) with no configured uplift`,
      event: events[0] ?? null,
    };
  }

  const value = round2(clamp(Number(strongest.salesUpliftFactor), 0, MAX_EVENT_UPLIFT));
  return {
    value,
    status: 'APPLIED',
    reason: `${strongest.eventName}: configured uplift ${value}`,
    event: strongest,
  };
}

export function composeMultipliers(values: number[], min = 0.5, max = 3): number {
  const product = values.reduce((acc, value) => acc * (Number.isFinite(value) ? value : 1), 1);
  // A closed store (0) must stay 0. Clamping it up to the floor would invent
  // half a day of demand on a day the store cannot sell anything.
  if (product <= 0) return 0;
  return round2(clamp(product, min, max));
}
