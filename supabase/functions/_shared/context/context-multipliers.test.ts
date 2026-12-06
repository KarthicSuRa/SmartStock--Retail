// Tests for context math. No database or network: these are the pure rules that
// decide whether a multiplier is applied, neutral or rejected.

import { assertEquals, assert } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  combineCalendarEvents,
  combineLocalEvents,
  composeMultipliers,
  weatherMultiplier,
} from "./multipliers.ts";
import { regionMatches, scopeMatchesStore } from "./scope.ts";
import type { CalendarEventFact, LocalEventFact, WeatherDay } from "./types.ts";

function weather(overrides: Partial<WeatherDay> = {}): WeatherDay {
  return {
    date: '2026-07-15',
    tempMaxC: 28,
    tempMinC: 18,
    tempAvgC: 23,
    apparentTempC: 24,
    precipitationMm: 0,
    precipitationProbabilityPct: 5,
    snowfallCm: 0,
    windSpeedKmh: 10,
    weatherCode: 0,
    ensembleSpreadC: null,
    ...overrides,
  };
}

function calendarEvent(overrides: Partial<CalendarEventFact> = {}): CalendarEventFact {
  return {
    eventType: 'PUBLIC_HOLIDAY',
    scopeType: 'NATIONAL',
    scopeId: 'NL',
    eventName: 'Test holiday',
    startDate: '2026-07-15',
    endDate: '2026-07-15',
    importanceWeight: 2,
    salesUpliftFactor: 1,
    isStoreClosed: false,
    source: 'TEST',
    ...overrides,
  };
}

function localEvent(overrides: Partial<LocalEventFact> = {}): LocalEventFact {
  return {
    eventName: 'Stadium match',
    venueName: 'Arena',
    distanceKm: 1.2,
    expectedAttendance: 20000,
    category: 'SPORTS',
    impactScore: 0.8,
    salesUpliftFactor: 1,
    startTime: '2026-07-15T19:00:00Z',
    endTime: null,
    source: 'TEST',
    sourceEventId: 'evt-1',
    ...overrides,
  };
}

Deno.test("category-aware weather is not a single hardcoded temperature band", () => {
  const hot = weather({ tempAvgC: 30 });
  const beverage = weatherMultiplier(hot, 'BEVERAGES Soft drinks water');
  const soup = weatherMultiplier(hot, 'SOUP canned meals');
  assert(beverage.value > soup.value, "hot weather should lift beverages more than soup");
  assert(beverage.value > 1 && soup.value < 1);

  const cold = weather({ tempAvgC: 0 });
  const coldBeverage = weatherMultiplier(cold, 'BEVERAGES Soft drinks water');
  const coldSoup = weatherMultiplier(cold, 'SOUP canned meals');
  assert(coldSoup.value > coldBeverage.value, "cold weather should lift soup more than cold drinks");
});

Deno.test("unknown categories keep the conservative legacy bands", () => {
  const factor = weatherMultiplier(weather({ tempAvgC: 26 }), '');
  assertEquals(factor.value, 1.3);
  assertEquals(factor.status, 'APPLIED');
});

Deno.test("rain lifts rain gear and damps general demand", () => {
  const rainy = weather({ tempAvgC: 18, precipitationProbabilityPct: 80, precipitationMm: 3, weatherCode: 61 });
  const umbrella = weatherMultiplier(rainy, 'UMBRELLA rain gear');
  const general = weatherMultiplier(rainy, 'HOUSEHOLD cleaning');
  assert(umbrella.value > 1, "umbrella demand should rise in rain");
  assert(general.value < 1, "general demand should soften in rain");
});

Deno.test("calendar events take the strongest uplift instead of compounding", () => {
  const combined = combineCalendarEvents([
    calendarEvent({ eventName: 'School holiday', salesUpliftFactor: 1.2 }),
    calendarEvent({ eventName: 'Public holiday', salesUpliftFactor: 1.5 }),
  ]);
  assertEquals(combined.value, 1.5);
  assertEquals(combined.status, 'APPLIED');
});

Deno.test("a closed store is zero, and neutral events stay neutral", () => {
  const closed = combineCalendarEvents([
    calendarEvent({ isStoreClosed: true, salesUpliftFactor: 2 }),
  ]);
  assertEquals(closed.value, 0);

  const neutral = combineCalendarEvents([calendarEvent({ salesUpliftFactor: 1 })]);
  assertEquals(neutral.value, 1);
  assertEquals(neutral.status, 'NONE');
});

Deno.test("local events never invent an uplift from the provider impact score", () => {
  const neutral = combineLocalEvents([localEvent({ impactScore: 0.95, salesUpliftFactor: 1 })]);
  assertEquals(neutral.value, 1);
  assertEquals(neutral.status, 'NONE');

  const configured = combineLocalEvents([
    localEvent({ eventName: 'Concert', salesUpliftFactor: 1.25 }),
  ]);
  assertEquals(configured.value, 1.25);
  assertEquals(configured.status, 'APPLIED');
});

Deno.test("composite multipliers stay bounded", () => {
  assertEquals(composeMultipliers([1.5, 1.5, 1.5, 1.5]), 3);
  assertEquals(composeMultipliers([0.2, 0.2]), 0.5);
});

Deno.test("a closed-store factor zeroes the composite instead of the floor", () => {
  assertEquals(composeMultipliers([1.3, 0, 1.2]), 0);
});

Deno.test("regional scopes match NL-NH and NH without matching unrelated regions", () => {
  assert(regionMatches('NL-NH', 'NH'));
  assert(regionMatches('NH', 'NL-NH'));
  assert(!regionMatches('NL-ZH', 'NH'));

  const store = { storeId: 'store-1', countryCode: 'NL', regionCode: 'NH' };
  assert(scopeMatchesStore({ scopeType: 'NATIONAL', scopeId: 'NL' }, store));
  assert(scopeMatchesStore({ scopeType: 'REGION', scopeId: 'NL-NH' }, store));
  assert(scopeMatchesStore({ scopeType: 'STORE', scopeId: 'store-1' }, store));
  assert(!scopeMatchesStore({ scopeType: 'REGION', scopeId: 'NL-ZH' }, store));
});
