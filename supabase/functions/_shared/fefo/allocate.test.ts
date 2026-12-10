import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { allocateFefo, FefoRow } from "./allocate.ts";

const row = (o: Partial<FefoRow>): FefoRow => ({
  batch_id: "b1", sku: "S1", description: "Milk", batch_number: "L1", expiry_date: "2026-12-12",
  remaining_qty: 30, days_until_expiry: 4, excess_at_risk: 20, target_store_id: "t1",
  target_store_name: "A", target_absorption_capacity: 13, priority: "HIGH", value_at_risk: 40, ...o,
});

Deno.test("excess is split across targets without exceeding it; value counted once", () => {
  const [b] = allocateFefo([
    row({ target_store_id: "t2", target_store_name: "B", target_absorption_capacity: 5 }),
    row({}),
    row({ target_store_id: "t3", target_store_name: "C", target_absorption_capacity: 9 }),
  ]);
  assertEquals(b.targets.map((t) => [t.store_id, t.transfer_qty]), [["t1", 13], ["t3", 7]]);
  assertEquals(b.transferable_qty, 20);
  assertEquals(b.unplaced_qty, 0);
  assertEquals(b.value_at_risk, 40);
});

Deno.test("batches sort by days to expiry, then value", () => {
  const out = allocateFefo([
    row({ batch_id: "late", days_until_expiry: 9, value_at_risk: 500 }),
    row({ batch_id: "soon-small", days_until_expiry: 2, value_at_risk: 10 }),
    row({ batch_id: "soon-big", days_until_expiry: 2, value_at_risk: 90 }),
  ]);
  assertEquals(out.map((b) => b.batch_id), ["soon-big", "soon-small", "late"]);
});

Deno.test("capacity short of excess leaves units unplaced", () => {
  const [b] = allocateFefo([row({ target_absorption_capacity: 6.8 })]);
  assertEquals(b.transferable_qty, 6);
  assertEquals(b.unplaced_qty, 14);
});
