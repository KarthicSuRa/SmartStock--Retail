import { assertEquals } from "jsr:@std/assert@^1";
import { persistReconciliations } from "./persist.ts";

// Minimal in-memory stand-in for the supabase-js query builder: enough for
// select/insert/update with eq/in filters.
type Row = Record<string, any>;
function fakeDb(tables: Record<string, Row[]>) {
  let seq = 0;
  return {
    tables,
    from(table: string) {
      tables[table] ??= [];
      const filters: Array<(r: Row) => boolean> = [];
      let op: "select" | "insert" | "update" = "select";
      let payload: any = null;
      const run = () => {
        const rows = tables[table];
        if (op === "insert") {
          const inserted = (Array.isArray(payload) ? payload : [payload]).map((r: Row) => ({ id: `id-${++seq}`, ...r }));
          rows.push(...inserted);
          return { data: inserted, error: null };
        }
        const matched = rows.filter((r) => filters.every((f) => f(r)));
        if (op === "update") matched.forEach((r) => Object.assign(r, payload));
        return { data: matched, error: null };
      };
      const b: any = {
        select: () => b,
        insert: (p: any) => { op = "insert"; payload = p; return b; },
        update: (p: any) => { op = "update"; payload = p; return b; },
        eq: (k: string, v: any) => { filters.push((r) => r[k] === v); return b; },
        gt: (k: string, v: any) => { filters.push((r) => Date.parse(r[k]) > Date.parse(v)); return b; },
        in: (k: string, v: any[]) => { filters.push((r) => v.includes(r[k])); return b; },
        maybeSingle: () => Promise.resolve({ data: run().data[0] ?? null, error: null }),
        then: (res: any, rej: any) => Promise.resolve(run()).then(res, rej),
      };
      return b;
    },
  };
}

const T = "00000000-0000-0000-0000-00000000000a";
const L = "00000000-0000-0000-0000-0000000000b1";

Deno.test("persists records, explains scraps, and does not duplicate open cases", async () => {
  const db = fakeDb({
    buffered_scraps: [
      { sap_plant_code: "1001", sku: "M2", quantity: 3, sync_status: "PENDING" },
      { sap_plant_code: "1001", sku: "M2", quantity: 9, sync_status: "SYNCED" },
      { sap_plant_code: "2002", sku: "M3", quantity: 9, sync_status: "PENDING" },
    ],
    operational_cases: [
      { id: "case-existing", tenant_id: T, location_id: L, material_id: "m3", case_type: "SAP_VARIANCE", status: "ASSIGNED" },
    ],
    inventory_position: [
      { tenant_id: T, location_id: L, material_id: "m1", reconciliation_status: "PENDING_RECONCILIATION" },
      { tenant_id: T, location_id: L, material_id: "m4", reconciliation_status: "PENDING_RECONCILIATION" },
    ],
  });

  const summary = await persistReconciliations(db, {
    tenantId: T,
    locationId: L,
    plantCode: "1001",
    source: "test",
    lines: [
      { materialId: "m1", sku: "M1", expectedQty: 10, sapQty: 10 },
      { materialId: "m2", sku: "M2", expectedQty: 7, sapQty: 10 },               // +3 explained by scrap
      { materialId: "m3", sku: "M3", expectedQty: 12, sapQty: 10, unitPrice: 4 }, // -2, existing case
      { materialId: "m4", sku: "M4", expectedQty: 0, sapQty: 8, unitPrice: 200 }, // +8, new case
    ],
  });

  assertEquals([summary.matched, summary.explained, summary.unexplained], [1, 1, 2]);
  assertEquals([summary.cases_opened, summary.cases_updated], [1, 1]);

  const cases = db.tables.operational_cases;
  assertEquals(cases.length, 2);
  const updated = cases.find((c) => c.id === "case-existing")!;
  assertEquals(updated.recommended_action.variance_delta, -2);
  assertEquals(updated.financial_exposure, 8);
  const opened = cases.find((c) => c.material_id === "m4")!;
  assertEquals([opened.status, opened.severity, opened.financial_exposure], ["OPEN", "CRITICAL", 1600]);

  const recs = db.tables.inventory_reconciliations;
  assertEquals(recs.length, 4);
  assertEquals(recs.find((r) => r.material_id === "m2")!.explanation.pending_scrap_qty, 3);
  assertEquals(recs.find((r) => r.material_id === "m3")!.operational_case_id, "case-existing");
  assertEquals(recs.find((r) => r.material_id === "m1")!.operational_case_id, null);

  const pos = db.tables.inventory_position;
  assertEquals(pos.find((p) => p.material_id === "m1")!.reconciliation_status, "MATCHED");
  assertEquals(pos.find((p) => p.material_id === "m4")!.reconciliation_status, "UNEXPLAINED_VARIANCE");

  // A second run updates the same cases instead of opening new ones.
  const again = await persistReconciliations(db, {
    tenantId: T, locationId: L, plantCode: "1001", source: "test",
    lines: [{ materialId: "m4", sku: "M4", expectedQty: 0, sapQty: 8, unitPrice: 200 }],
  });
  assertEquals([again.cases_opened, again.cases_updated], [0, 1]);
  assertEquals(db.tables.operational_cases.length, 2);
});

Deno.test("returns after the checkpoint and stock in transit explain SAP differences", async () => {
  const CP = "2026-12-01T00:00:00Z";
  const db = fakeDb({
    inventory_position: [
      { tenant_id: T, location_id: L, material_id: "r1", checkpoint_watermark: CP, in_transit_qty: 0 },
      { tenant_id: T, location_id: L, material_id: "r2", checkpoint_watermark: CP, in_transit_qty: 6 },
      { tenant_id: T, location_id: L, material_id: "r3", checkpoint_watermark: null, in_transit_qty: 0 },
    ],
    inventory_events: [
      // r1: two counted returns, one before the checkpoint, one invalid, one at another location.
      { tenant_id: T, location_id: L, material_id: "r1", event_type: "RETURN", quantity_delta: 2, business_timestamp: "2026-12-02T10:00:00Z", sequence_status: "IN_ORDER" },
      { tenant_id: T, location_id: L, material_id: "r1", event_type: "RETURN", quantity_delta: 1, business_timestamp: "2026-12-03T10:00:00Z", sequence_status: "IN_ORDER" },
      { tenant_id: T, location_id: L, material_id: "r1", event_type: "RETURN", quantity_delta: 7, business_timestamp: "2026-11-30T10:00:00Z", sequence_status: "IN_ORDER" },
      { tenant_id: T, location_id: L, material_id: "r1", event_type: "RETURN", quantity_delta: 5, business_timestamp: "2026-12-03T11:00:00Z", sequence_status: "DUPLICATE" },
      { tenant_id: T, location_id: "other", material_id: "r1", event_type: "RETURN", quantity_delta: 9, business_timestamp: "2026-12-03T10:00:00Z", sequence_status: "IN_ORDER" },
      // r3 has no checkpoint: nothing to compare against.
      { tenant_id: T, location_id: L, material_id: "r3", event_type: "RETURN", quantity_delta: 4, business_timestamp: "2026-12-03T10:00:00Z", sequence_status: "IN_ORDER" },
    ],
  });

  const summary = await persistReconciliations(db, {
    tenantId: T, locationId: L, plantCode: null, source: "test",
    lines: [
      { materialId: "r1", sku: "R1", expectedQty: 13, sapQty: 10 },   // -3 = returns 2 + 1
      { materialId: "r2", sku: "R2", expectedQty: 10, sapQty: 16 },   // +6 = in transit
      { materialId: "r3", sku: "R3", expectedQty: 14, sapQty: 10 },   // -4, return not counted
    ],
  });

  assertEquals([summary.matched, summary.explained, summary.unexplained], [0, 2, 1]);
  const recs = db.tables.inventory_reconciliations;
  const r1 = recs.find((r) => r.material_id === "r1")!;
  assertEquals([r1.explanation.pending_return_qty, r1.explained_variance, r1.unexplained_variance], [3, -3, 0]);
  assertEquals(r1.explanation.explained_by, { scrap: 0, in_transit: 0, returns: -3 });
  const r2 = recs.find((r) => r.material_id === "r2")!;
  assertEquals([r2.explanation.in_transit_qty, r2.explained_variance, r2.status], [6, 6, "EXPLAINED_VARIANCE"]);
  const r3 = recs.find((r) => r.material_id === "r3")!;
  assertEquals([r3.explanation.pending_return_qty, r3.unexplained_variance, r3.status], [0, -4, "UNEXPLAINED_VARIANCE"]);
  assertEquals(summary.lines.find((l) => l.sku === "R1")!.pending_return_qty, 3);
});
