import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { computeOnOrder, ON_ORDER_STATUSES } from "./on-order.ts";

const DAY = 86_400_000;
const now = Date.parse("2026-12-08T12:00:00Z");
const ago = (d: number) => new Date(now - d * DAY).toISOString();
const row = (status: string, qty: number, createdDaysAgo: number, extra: Record<string, string | null> = {}) =>
  ({ status, qty_rounded: qty, created_at: ago(createdDaysAgo), ...extra });

Deno.test("every open status counts, closed ones do not", () => {
  const rows = [
    ...ON_ORDER_STATUSES.map((s) => row(s, 1, 1)),
    row("rejected", 100, 1), row("erp_rejected", 100, 1), row("completed", 100, 1),
  ];
  const r = computeOnOrder(rows, [], now, 7, 7);
  assertEquals(r.qty, ON_ORDER_STATUSES.length);
  assertEquals(r.counted, ON_ORDER_STATUSES.length);
});

Deno.test("raised in SAP counts from the day it was raised, not from creation", () => {
  // created 20 days ago, raised yesterday: still on order for a 7 + 7 day window
  const r = computeOnOrder([row("raised_in_sap", 10, 20, { raised_at: ago(1) })], [], now, 7, 7);
  assertEquals(r.qty, 10);
  assertEquals(r.expired, 0);
});

Deno.test("stops counting after lead time plus review period with no receipt", () => {
  const rows = [row("submitted_to_erp", 10, 20, { submitted_at: ago(15) }), row("raised_in_sap", 4, 20, { raised_at: ago(13) })];
  const r = computeOnOrder(rows, [], now, 7, 7);
  assertEquals(r.qty, 4);
  assertEquals(r.expired, 1);
});

Deno.test("a goods receipt after the requisition was raised ends it", () => {
  const r = computeOnOrder([row("approved", 10, 5, { approved_at: ago(4) })], [now - 1 * DAY], now, 7, 7);
  assertEquals(r.qty, 0);
  assertEquals(r.received, 1);
});

Deno.test("a goods receipt from before the requisition does not end it", () => {
  const r = computeOnOrder([row("approved", 10, 5, { approved_at: ago(4) })], [now - 9 * DAY], now, 7, 7);
  assertEquals(r.qty, 10);
});

Deno.test("bad quantities and dates are ignored, not counted", () => {
  const r = computeOnOrder([
    { status: "staged", qty_rounded: null, created_at: ago(1) },
    { status: "staged", qty_rounded: 5, created_at: null },
    { status: "staged", qty_rounded: "abc", created_at: ago(1) },
  ], [], now, 7, 7);
  assertEquals(r.qty, 0);
});

Deno.test("a partial delivery leaves the undelivered remainder on order", () => {
  const r = computeOnOrder([row("raised_in_sap", 20, 5, { raised_at: ago(3) })], [{ at: now - 1 * DAY, qty: 12 }], now, 7, 7);
  assertEquals([r.qty, r.counted, r.received], [8, 1, 0]);
});

Deno.test("receipts are allocated to the oldest open requisition first", () => {
  const rows = [
    row("raised_in_sap", 10, 6, { raised_at: ago(5) }),
    row("approved", 6, 3, { approved_at: ago(2) }),
  ];
  const r = computeOnOrder(rows, [{ at: now - 1 * DAY, qty: 13 }], now, 7, 7);
  // 10 covers the older one, 3 of the newer one's 6 arrived.
  assertEquals([r.qty, r.counted, r.received], [3, 1, 1]);
});
