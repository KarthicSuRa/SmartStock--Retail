import { assertEquals } from "jsr:@std/assert@^1";
import { carryBackReturns, fetchDailySales, lastCompleteDay, localDate, safeTimeZone } from "./sales-history.ts";
import { parseCsv, validateRows } from "./history-import.ts";
import { hasHeldEvents } from "../pos/held-events.ts";

Deno.test("days are cut at the store's midnight", () => {
  assertEquals(localDate("2026-06-01T23:30:00Z", "Europe/Amsterdam"), "2026-06-02");
  assertEquals(localDate("2026-06-02T02:00:00Z", "America/New_York"), "2026-06-01");
  assertEquals(safeTimeZone("Mars/Olympus"), "UTC");
  assertEquals(lastCompleteDay("Europe/Amsterdam", new Date("2026-06-01T23:30:00Z")).toISOString().slice(0, 10), "2026-06-01");
});

Deno.test("a late void or return comes off the most recent earlier sales", () => {
  const net = carryBackReturns(new Map([["2026-06-01", 5], ["2026-06-02", 1], ["2026-06-03", -3]]));
  assertEquals([...net.values()], [3, 0, 0]);
});

type Row = Record<string, unknown>;
/** Answers each table with fixed rows; `first` answers maybeSingle. */
function fakeDb(events: Row[], imported: Row[], first: Row | null) {
  return {
    from(table: string) {
      const rows = table === "historical_daily_sales" ? imported : events;
      const builder: Record<string, unknown> = {};
      for (const m of ["select", "eq", "in", "not", "gte", "lte", "order", "limit"]) builder[m] = () => builder;
      builder.range = (from: number) => Promise.resolve({ data: from === 0 ? rows : [], error: null });
      builder.maybeSingle = () => Promise.resolve({ data: first, error: null });
      return builder;
    },
  };
}

const window = { tenantId: "t", locationId: "s", materialId: "m", since: new Date("2026-06-01T00:00:00Z"), until: new Date("2026-06-10T23:59:59Z"), timeZone: "Europe/Amsterdam" };

Deno.test("returns lower demand, and imported history stops at the first live sale", async () => {
  const events = [
    { business_timestamp: "2026-06-05T10:00:00Z", event_type: "SALE", quantity_delta: -8 },
    { business_timestamp: "2026-06-06T10:00:00Z", event_type: "RETURN", quantity_delta: 2 },
  ];
  const imported = [
    { sale_date: "2026-06-02", units_sold: 10, units_returned: 1 },
    { sale_date: "2026-06-05", units_sold: 99, units_returned: 0 },
  ];
  const { byDate } = await fetchDailySales(fakeDb(events, imported, events[0]), window);
  assertEquals(Object.fromEntries(byDate), { "2026-06-02": 9, "2026-06-05": 6, "2026-06-06": 0 });
});

Deno.test("imported history is used when there are no live sales yet", async () => {
  const { byDate } = await fetchDailySales(fakeDb([], [{ sale_date: "2026-06-03", units_sold: 4, units_returned: 0 }], null), window);
  assertEquals(Object.fromEntries(byDate), { "2026-06-03": 4 });
});

Deno.test("import accepts semicolon CSV and rejects bad or unfinished days", () => {
  const good = validateRows(parseCsv('\uFEFFsku;date;units_sold\r\n"A;1";2026-05-01;3\r\n'), "2026-06-01");
  assertEquals(good.errors, []);
  assertEquals(good.rows, [{ sku: "A;1", date: "2026-05-01", units_sold: 3, units_returned: 0 }]);
  const bad = validateRows([
    { sku: "A", date: "2026-02-30", units_sold: 1 },
    { sku: "A", date: "2026-06-01", units_sold: 1 },
    { sku: "A", date: "2026-05-01", units_sold: "-1" },
    { sku: "A", date: "2026-05-02", units_sold: 1 },
    { sku: "A", date: "2026-05-02", units_sold: 1 },
  ], "2026-06-01");
  assertEquals(bad.errors.length, 4);
});

Deno.test("a held event in a till batch is detected", () => {
  assertEquals(hasHeldEvents({ results: [{ status: "ACCEPTED" }, { status: "DUPLICATE", quarantined: true }] }), true);
  assertEquals(hasHeldEvents({ status: "ACCEPTED", quarantined: false }), false);
  assertEquals(hasHeldEvents(null), false);
});
