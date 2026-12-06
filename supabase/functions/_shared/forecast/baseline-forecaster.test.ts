// Tests for the deterministic baseline forecaster.
// Run: npx -y deno test --no-lock --node-modules-dir=auto supabase/functions/_shared/forecast/baseline-forecaster.test.ts

import { assertEquals, assert } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  aggregateWindow, BASELINE_MODEL_VERSION, forecastDemand,
  DemandObservation,
} from "./baseline-forecaster.ts";

function syntheticHistory(days: number): DemandObservation[] {
  const rows: DemandObservation[] = [];
  const start = Date.UTC(2026, 6, 1);
  for (let i = 0; i < days; i++) {
    const date = new Date(start + i * 86400000);
    const weekday = date.getUTCDay();
    const weekendLift = weekday === 0 || weekday === 6 ? 1.4 : 1;
    const trend = 1 + i / days * 0.2;
    rows.push({
      date: date.toISOString().split('T')[0],
      qty: Math.round(10 * weekendLift * trend),
    });
  }
  return rows;
}

Deno.test("baseline produces finite P50/P90 with an out-of-sample backtest", () => {
  const result = forecastDemand({ history: syntheticHistory(56), horizonDays: 7 });
  assertEquals(result.modelVersion, BASELINE_MODEL_VERSION);
  assertEquals(result.points.length, 7);
  assert(result.backtest !== null, "backtest should be available with 56 days of history");
  assert(Number.isFinite(result.backtest!.wape));
  assert(Number.isFinite(result.backtest!.naiveWape));
  for (const point of result.points) {
    assert(Number.isFinite(point.p50) && point.p50 >= 0);
    assert(point.p90 >= point.p50, "P90 must never be below P50");
    assert(Number.isFinite(point.contextFactor));
  }
});

Deno.test("stockout days are censored, not treated as zero demand", () => {
  const history = syntheticHistory(56);
  history[30] = { ...history[30], qty: 0, stockout: true };
  const result = forecastDemand({ history, horizonDays: 3 });
  assertEquals(result.diagnostics.stockoutDays, 1);
  assertEquals(result.diagnostics.usableDays, 55);
});

Deno.test("context features scale demand and aggregate over a window", () => {
  const history = syntheticHistory(56);
  const last = history[history.length - 1].date;
  const next = new Date(new Date(`${last}T00:00:00Z`).getTime() + 86400000).toISOString().split('T')[0];
  const result = forecastDemand({
    history,
    horizonDays: 5,
    features: [{ date: next, weather: 1.2, holiday: 1, promotion: 1.5 }],
  });
  assert(result.points[0].contextFactor > 1.7, "1.2 × 1.5 context should be applied and capped at 3");
  const window = aggregateWindow(result.points, 3);
  assert(window.p50 > 0 && window.p90 >= window.p50);
  assertEquals(result.points.length, 5);
});

Deno.test("sparse history is handled without fabricating confidence", () => {
  const result = forecastDemand({ history: syntheticHistory(10), horizonDays: 3 });
  assertEquals(result.backtest, null);
  assert(result.diagnostics.uncertaintyMultiplier >= 1);
  assertEquals(result.points.length, 3);
});

function seasonalHistory(days: number): DemandObservation[] {
  const rows: DemandObservation[] = [];
  const start = Date.UTC(2024, 0, 1);
  for (let i = 0; i < days; i++) {
    const date = new Date(start + i * 86400000);
    const doy = Math.floor((date.getTime() - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86400000);
    const season = 1 + 0.6 * Math.sin((2 * Math.PI * (doy - 80)) / 365.25);
    const weekend = date.getUTCDay() === 0 || date.getUTCDay() === 6 ? 1.35 : 1;
    rows.push({
      date: date.toISOString().split('T')[0],
      qty: Math.max(0, Math.round(9 * season * weekend)),
    });
  }
  return rows;
}

Deno.test("quantiles are ordered and calibrated, not a fixed multiplier", () => {
  const result = forecastDemand({ history: seasonalHistory(520), horizonDays: 90 });
  assert(result.diagnostics.annualSeasonalityEnabled, "520 days should enable annual seasonality");
  for (const point of result.points) {
    assert(point.p10 <= point.p50, "P10 must not exceed P50");
    assert(point.p50 <= point.p90, "P50 must not exceed P90");
    assert(point.p90 <= point.p95, "P90 must not exceed P95");
    assert(Number.isFinite(point.p10) && Number.isFinite(point.p95));
  }
  const summer = result.points.filter((point) => {
    const month = new Date(`${point.date}T00:00:00Z`).getUTCMonth();
    return month === 6 || month === 7;
  });
  assert(summer.length > 0, "horizon should reach July/August");
  assert(summer.some((point) => point.annualFactor > 1.05), "summer should carry a positive annual factor");
});

Deno.test("rolling-origin backtest reports pinball loss, MASE and interval width", () => {
  const result = forecastDemand({ history: seasonalHistory(180), horizonDays: 14 });
  const backtest = result.backtest;
  assert(backtest !== null);
  assert(backtest!.folds >= 1);
  assert(Number.isFinite(backtest!.pinballLoss) && backtest!.pinballLoss >= 0);
  assert(Number.isFinite(backtest!.mase) && backtest!.mase >= 0);
  assert(backtest!.intervalWidth >= 0);
  assert(backtest!.p10Coverage >= 0 && backtest!.p10Coverage <= 1);
  assert(backtest!.p90Coverage >= 0 && backtest!.p90Coverage <= 1);
  assert(backtest!.p10Coverage <= backtest!.p90Coverage);
});

Deno.test("a censored stockout day does not collapse the level", () => {
  const history = seasonalHistory(120);
  const clean = forecastDemand({ history, horizonDays: 7 });
  const censored = history.map((row, index) =>
    index === history.length - 1 ? { ...row, qty: 0, stockout: true } : row
  );
  const withStockout = forecastDemand({ history: censored, horizonDays: 7 });
  const ratio = withStockout.points[0].p50 / clean.points[0].p50;
  assert(ratio > 0.75 && ratio < 1.25, `stockout imputation should keep the level stable, ratio=${ratio}`);
  assert(withStockout.diagnostics.imputedStockoutDays >= 1);
});

Deno.test("annual seasonality stays disabled without a year of history", () => {
  const result = forecastDemand({ history: seasonalHistory(120), horizonDays: 14 });
  assert(!result.diagnostics.annualSeasonalityEnabled);
  for (const point of result.points) {
    assertEquals(point.annualFactor, 1);
  }
});
