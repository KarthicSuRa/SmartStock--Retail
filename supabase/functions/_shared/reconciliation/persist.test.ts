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
