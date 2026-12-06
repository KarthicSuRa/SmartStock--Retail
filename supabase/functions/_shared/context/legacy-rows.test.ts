// Tests for the legacy compatibility row builders.
// Run: npx -y deno test --no-lock --node-modules-dir=auto supabase/functions/_shared/context/legacy-rows.test.ts

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { buildLegacyWeatherRow } from "./legacy-rows.ts";

Deno.test("legacy weather row maps provider fields", () => {
  const row = buildLegacyWeatherRow({
    tenantId: "t1",
    storeId: "s1",
    fetchedAt: "2026-01-01T00:00:00Z",
    row: {
      date: "2026-01-02",
      tempMaxC: 12,
      tempMinC: 4,
      tempAvgC: 8,
      precipitationMm: 2.5,
      weatherCode: 3,
    } as any,
  });

  assertEquals(row.tenant_id, "t1");
  assertEquals(row.store_id, "s1");
  assertEquals(row.forecast_for_date, "2026-01-02");
  assertEquals(row.temp_max_c, 12);
  assertEquals(row.temp_min_c, 4);
  assertEquals(row.temp_avg_c, 8);
  assertEquals(row.precipitation_mm, 2.5);
  assertEquals(row.weather_condition, "Clouds");
  assertEquals(row.fetched_at, "2026-01-01T00:00:00Z");
});

Deno.test("legacy weather row never resets a configured retail impact", () => {
  const row = buildLegacyWeatherRow({
    tenantId: "t1",
    storeId: "s1",
    row: { date: "2026-01-02", weatherCode: 0 } as any,
  });
  // The column is a business-configured override. Re-ingesting provider data
  // must not include it, so an upsert cannot null it out.
  assertEquals("retail_impact_score" in row, false);
});
