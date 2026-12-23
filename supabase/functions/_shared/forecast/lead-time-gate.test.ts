import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { hasRecentShift, judgeWeeks, WeekOutcome } from "./lead-time-gate.ts";
import { DemandObservation, forecastDemand } from "./baseline-forecaster.ts";

const weeks = (actuals: number[], forecast = 70): WeekOutcome[] =>
  actuals.map((actual) => ({ actual, forecast, simple: forecast }));
const normal = [66, 74, 69, 72, 68, 73, 67, 71, 70, 72];

Deno.test("accurate weekly totals pass", () => {
  assert(judgeWeeks(weeks([...normal, 68, 72])).passed);
});

Deno.test("a halving in the last two weeks is caught even though the average looks fine", () => {
  const verdict = judgeWeeks(weeks([...normal, 35, 36]));
  assert(verdict.wape < 0.35);
  assert(verdict.recentShift);
  assertEquals(verdict.passed, false);
});

Deno.test("a large miss that is usual for the item is not a shift", () => {
  const noisy = [40, 100, 45, 95, 40, 100, 45, 95, 40, 100];
  assertEquals(hasRecentShift(weeks([...noisy, 50, 55])), false);
});

Deno.test("too high an error, or losing to the plain average, fails", () => {
  assertEquals(judgeWeeks(weeks(Array(12).fill(40))).passed, false);
  const beaten = weeks(normal).map((w) => ({ ...w, forecast: 80, simple: 70 }));
  assertEquals(judgeWeeks(beaten).passed, false);
});

function history(days: number, qty: (i: number) => number): DemandObservation[] {
  return Array.from({ length: days }, (_, i) => ({
    date: new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10),
    qty: qty(i),
  }));
}
const next = (h: DemandObservation[]) => forecastDemand({ history: h, horizonDays: 7 }).points[0];

Deno.test("a sustained climb is extended; a single jump is not", () => {
  const climbing = next(history(120, (i) => 20 + Math.floor(i / 4)));
  assert(climbing.trendFactor > 1.05, `trend ${climbing.trendFactor}`);
  assertEquals(next(history(120, (i) => (i < 106 ? 10 : 15))).trendFactor, 1);
});

Deno.test("the weekly gate needs 16 weeks of history", () => {
  assertEquals(forecastDemand({ history: history(111, () => 10), horizonDays: 7 }).leadTime, null);
  const judged = forecastDemand({ history: history(112, () => 10), horizonDays: 7 }).leadTime!;
  assertEquals(judged.weeks, 12);
  assert(judged.passed);
});
