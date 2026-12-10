import { assertEquals, assertAlmostEquals } from "jsr:@std/assert@^1";
import { buildDailyHistory, calendarDays, computeVelocity } from "./sales-history.ts";

const since = new Date("2026-11-01T00:00:00Z");
const until = new Date("2026-11-14T23:59:59Z");

Deno.test("one sale in 14 in-stock days is 1/14 per day, not 1 per day", () => {
  const h = buildDailyHistory(new Map([["2026-11-05", 1]]), new Set(), since, until);
  assertEquals(h.length, 14);
  const v = computeVelocity(h);
  assertAlmostEquals(v.velocityDaily, 1 / 14, 1e-4);
  assertEquals([v.inStockDays, v.sellingDays, v.stockoutDays], [14, 1, 0]);
});

Deno.test("stockout days are excluded from the average, zero-sale in-stock days are not", () => {
  const sales = new Map([["2026-11-01", 10], ["2026-11-02", 10]]);
  // Days 3-7 out of stock; days 8-14 in stock with no sales.
  const out = new Set(calendarDays(new Date("2026-11-03T00:00:00Z"), new Date("2026-11-07T00:00:00Z")));
  const v = computeVelocity(buildDailyHistory(sales, out, since, until));
  assertEquals(v.inStockDays, 9);
  assertEquals(v.stockoutDays, 5);
  assertAlmostEquals(v.velocityDaily, 20 / 9, 1e-4);
});

Deno.test("constant demand has zero variation; no sales gives zero velocity", () => {
  const steady = new Map(calendarDays(since, until).map((d) => [d, 3]));
  assertEquals(computeVelocity(buildDailyHistory(steady, new Set(), since, until)).coefficientOfVariation, 0);
  const none = computeVelocity(buildDailyHistory(new Map(), new Set(), since, until));
  assertEquals([none.velocityDaily, none.coefficientOfVariation], [0, 0]);
});

Deno.test("calendar spans month boundaries", () => {
  assertEquals(calendarDays(new Date("2026-11-29T10:00:00Z"), new Date("2026-12-02T01:00:00Z")),
    ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"]);
});
