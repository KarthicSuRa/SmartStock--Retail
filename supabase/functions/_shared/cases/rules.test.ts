import { assertEquals, assert } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { evaluateStockout, evaluateExpiry, daysUntil, PlanningRow } from "./rules.ts";

const NOW = Date.UTC(2026, 11, 8, 9, 0, 0);
const row = (o: Partial<PlanningRow>): PlanningRow => ({
  store_id: "s", material_id: "m", sku: "SKU1",
  available_qty: 10, forecast_velocity_daily: 4, safety_stock: 5, reorder_point: 33,
  lead_time_days: 7, runout_days: 2.5, unit_cost: 2, stock_status: "STOCKOUT_IMMINENT",
  ...o,
});

Deno.test("healthy and replenishment-needed items are not stockout cases", () => {
  assertEquals(evaluateStockout(row({ stock_status: "HEALTHY" }), NOW), null);
  assertEquals(evaluateStockout(row({ stock_status: "REPLENISHMENT_NEEDED" }), NOW), null);
});

Deno.test("stockout exposure is lead-time demand not covered, at standard price", () => {
  const c = evaluateStockout(row({}), NOW)!;
  // 4/day × 7 days = 28 demand, 10 available → 18 short × 2 = 36
  assertEquals(c.financial_exposure, 36);
  assertEquals((c.recommended_action as any).lost_sales_units, 18);
  // runout 2.5 d ≤ 7/2 → HIGH
  assertEquals(c.severity, "HIGH");
  // 4 × (7 + 7) + 5 − 10 = 51
  assertEquals((c.recommended_action as any).suggested_order_qty, 51);
});

Deno.test("no price or no velocity gives null figures, not invented ones", () => {
  assertEquals(evaluateStockout(row({ unit_cost: null }), NOW)!.financial_exposure, null);
  const c = evaluateStockout(row({ forecast_velocity_daily: null, stock_status: "CRITICAL_RISK", available_qty: 3 }), NOW)!;
  assertEquals(c.financial_exposure, null);
  assertEquals((c.recommended_action as any).suggested_order_qty, null);
  assertEquals(c.severity, "HIGH");
});

Deno.test("out of stock is critical with a 4 hour due time", () => {
  const c = evaluateStockout(row({ available_qty: 0, stock_status: "CRITICAL_RISK" }), NOW)!;
  assertEquals(c.severity, "CRITICAL");
  assertEquals(c.due_at, new Date(NOW + 4 * 3600_000).toISOString());
  assertEquals(c.financial_exposure, 56);
});

Deno.test("daysUntil counts calendar days in UTC", () => {
  assertEquals(daysUntil("2026-12-08", NOW), 0);
  assertEquals(daysUntil("2026-12-11", NOW), 3);
});

Deno.test("expiry risk applies FEFO demand across batches", () => {
  const batches = [
    { id: "b2", batch_number: "B2", expiry_date: "2026-12-12", remaining_qty: 10 }, // 4 days
    { id: "b1", batch_number: "B1", expiry_date: "2026-12-10", remaining_qty: 10 }, // 2 days
  ];
  // velocity 3: B1 sells 6 by day 2 → 4 at risk; B2 gets 3×4 − 6 = 6 → 4 at risk
  const c = evaluateExpiry(batches, { velocity: 3, unitCost: 1.5, horizonDays: 5 }, NOW)!;
  assertEquals((c.recommended_action as any).at_risk_qty, 8);
  assertEquals(c.financial_exposure, 12);
  assertEquals(c.severity, "HIGH");
});

Deno.test("expiry: fast sellers are not at risk; unknown velocity puts all units at risk", () => {
  const batches = [{ id: "b", batch_number: "B", expiry_date: "2026-12-12", remaining_qty: 10 }];
  assertEquals(evaluateExpiry(batches, { velocity: 5, unitCost: 1, horizonDays: 5 }, NOW), null);
  const c = evaluateExpiry(batches, { velocity: null, unitCost: null, horizonDays: 5 }, NOW)!;
  assertEquals((c.recommended_action as any).at_risk_qty, 10);
  assertEquals(c.financial_exposure, null);
  assert(c.severity === "MEDIUM");
});
