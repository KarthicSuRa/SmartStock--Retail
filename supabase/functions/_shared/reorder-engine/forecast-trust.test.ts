// Tests for quantile-forecast trust evaluation.
// Run: npx -y deno test --no-lock --node-modules-dir=auto supabase/functions/_shared/reorder-engine/forecast-trust.test.ts

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  evaluateForecastTrust,
  PersistedForecastRow,
  selectForecastVersion,
} from "./forecast-trust.ts";

function row(
  version: string,
  horizon: number,
  generatedAt: string,
  p50 = 10,
  p90 = 15,
): PersistedForecastRow {
  return {
    horizon_days: horizon,
    model_version: version,
    p50_qty: p50,
    p90_qty: p90,
    generated_at: generatedAt,
    forecast_date: `2026-01-${String(horizon).padStart(2, "0")}`,
  };
}

const goodAccuracy = {
  status: "MEASURED",
  backtest_wape: 0.12,
  backtest_p90_coverage: 0.9,
};

Deno.test("missing accuracy record is not trusted", () => {
  const result = evaluateForecastTrust({
    today: "2026-01-01",
    rows: [row("v2", 1, "2026-01-01T00:00:00Z"), row("v2", 2, "2026-01-01T00:00:00Z")],
    accuracy: null,
    leadTimeDays: 2,
  });
  assertEquals(result.trusted, false);
  assertEquals(result.reason.includes("no accuracy record"), true);
});

Deno.test("accuracy row without metrics is not evidence", () => {
  const result = evaluateForecastTrust({
    today: "2026-01-01",
    rows: [row("v2", 1, "2026-01-01T00:00:00Z"), row("v2", 2, "2026-01-01T00:00:00Z")],
    accuracy: { status: "PENDING" },
    leadTimeDays: 2,
  });
  assertEquals(result.trusted, false);
});

Deno.test("DRIFT accuracy is never trusted and marks drift", () => {
  const result = evaluateForecastTrust({
    today: "2026-01-01",
    rows: [row("v2", 1, "2026-01-01T00:00:00Z"), row("v2", 2, "2026-01-01T00:00:00Z")],
    accuracy: { ...goodAccuracy, status: "DRIFT" },
    leadTimeDays: 2,
  });
  assertEquals(result.trusted, false);
  assertEquals(result.drifted, true);
});

Deno.test("measured accuracy inside thresholds is trusted", () => {
  const result = evaluateForecastTrust({
    today: "2026-01-01",
    rows: [row("v2", 1, "2026-01-01T00:00:00Z"), row("v2", 2, "2026-01-01T00:00:00Z")],
    accuracy: goodAccuracy,
    leadTimeDays: 2,
  });
  assertEquals(result.trusted, true);
  assertEquals(result.modelVersion, "v2");
  assertEquals(result.windowRows.length, 2);
});

Deno.test("WAPE above threshold falls back to statistics", () => {
  const result = evaluateForecastTrust({
    today: "2026-01-01",
    rows: [row("v2", 1, "2026-01-01T00:00:00Z"), row("v2", 2, "2026-01-01T00:00:00Z")],
    accuracy: { ...goodAccuracy, backtest_wape: 0.5 },
    leadTimeDays: 2,
  });
  assertEquals(result.trusted, false);
});

Deno.test("too few horizon rows inside the lead time is not trusted", () => {
  const result = evaluateForecastTrust({
    today: "2026-01-01",
    rows: [row("v2", 5, "2026-01-01T00:00:00Z")],
    accuracy: goodAccuracy,
    leadTimeDays: 2,
  });
  assertEquals(result.trusted, false);
});

Deno.test("newest model version wins over a larger stale version", () => {
  const rows = [
    row("v1", 1, "2025-12-01T00:00:00Z"),
    row("v1", 2, "2025-12-01T00:00:00Z"),
    row("v1", 3, "2025-12-01T00:00:00Z"),
    row("v2", 1, "2026-01-01T00:00:00Z"),
  ];
  const selected = selectForecastVersion(rows);
  assertEquals(selected?.version, "v2");
  assertEquals(selected?.rows.length, 1);
});

Deno.test("no rows yields an untrusted empty result", () => {
  const result = evaluateForecastTrust({ rows: [], accuracy: goodAccuracy, leadTimeDays: 3 });
  assertEquals(result.trusted, false);
  assertEquals(result.modelVersion, null);
});

const week = Array.from({ length: 14 }, (_, i) => row("v2", i + 1, "2026-01-01T00:00:00Z", 20, 26));

Deno.test("an ageing forecast still supplies the full lead time", () => {
  const result = evaluateForecastTrust({ today: "2026-01-05", rows: week.slice(4), accuracy: goodAccuracy, leadTimeDays: 7 });
  assertEquals(result.trusted, true);
  assertEquals(result.windowRows.length, 7);
  assertEquals(result.windowRows[0].forecast_date, "2026-01-05");
});

Deno.test("a forecast that no longer covers the lead time is not used", () => {
  const result = evaluateForecastTrust({ today: "2026-01-11", rows: week.slice(10), accuracy: goodAccuracy, leadTimeDays: 7 });
  assertEquals(result.trusted, false);
  assertEquals(result.reason, "forecast covers only 4 of the next 7 days");
});

Deno.test("a drifting live result overrides a passing backtest", () => {
  const result = evaluateForecastTrust({
    rows: [{ horizon_days: 1, model_version: "v", p50_qty: 1, p90_qty: 2, forecast_date: "2026-06-01" }],
    accuracy: { status: "PENDING", backtest_wape: 0.1, backtest_p90_coverage: 0.9, live_status: "DRIFT" },
    leadTimeDays: 1,
    today: "2026-06-01",
  });
  assertEquals([result.trusted, result.drifted], [false, true]);
});
