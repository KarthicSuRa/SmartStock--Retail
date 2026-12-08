import { assertEquals } from "jsr:@std/assert@^1";
import { persistReconciliations } from "./persist.ts";

import { fakeDb } from "./fake-db.ts";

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

const SAP_POSTING = "2026-12-01T00:00:00Z";
const sapAdapter = (latest: string | null | Error) => ({
  fetchLatestPosPosting: () => latest instanceof Error ? Promise.reject(latest) : Promise.resolve(latest),
});
const ev = (material_id: string, event_type: string, quantity_delta: number, business_timestamp: string, extra: Record<string, unknown> = {}) =>
  ({ tenant_id: T, location_id: L, material_id, event_type, quantity_delta, business_timestamp, sequence_status: "IN_ORDER", ...extra });

Deno.test("POS sales and returns after SAP's last POS posting explain the difference, in their own direction", async () => {
  const db = fakeDb({
    inventory_position: [
      { tenant_id: T, location_id: L, material_id: "p1", in_transit_qty: 0 },
      { tenant_id: T, location_id: L, material_id: "p2", in_transit_qty: 0 },
      { tenant_id: T, location_id: L, material_id: "p3", in_transit_qty: 6 },
      { tenant_id: T, location_id: L, material_id: "p4", in_transit_qty: 0 },
    ],
    inventory_events: [
      // p1: sales 5 and a return 1 after the posting (net 4); counted events only.
      ev("p1", "SALE", -5, "2026-12-02T10:00:00Z"),
      ev("p1", "RETURN", 1, "2026-12-03T10:00:00Z"),
      ev("p1", "SALE", -7, "2026-11-30T10:00:00Z"),                                   // before the posting: SAP has it
      ev("p1", "SALE", -9, "2026-12-03T11:00:00Z", { sequence_status: "DUPLICATE" }),  // skipped
      ev("p1", "SALE", -9, "2026-12-03T11:00:00Z", { sequence_status: "INVALID" }),    // skipped
      ev("p1", "SALE", -9, "2026-12-03T11:00:00Z", { quarantined: true }),             // skipped
      { ...ev("p1", "SALE", -9, "2026-12-03T10:00:00Z"), location_id: "other" },        // another store
      // p2: net returns after the posting.
      ev("p2", "SALE", -1, "2026-12-02T10:00:00Z"),
      ev("p2", "SALE_REVERSAL", 4, "2026-12-02T11:00:00Z"),
      // p3: in transit only (information, explains nothing), no POS movement.
    ],
  });

  const summary = await persistReconciliations(db, {
    tenantId: T, locationId: L, plantCode: "1001", source: "test", adapter: sapAdapter(SAP_POSTING),
    lines: [
      { materialId: "p1", sku: "P1", expectedQty: 6, sapQty: 10 },    // +4 = net sales 5 - 1
      { materialId: "p2", sku: "P2", expectedQty: 13, sapQty: 10 },   // -3 = 4 returned - 1 sold
      { materialId: "p3", sku: "P3", expectedQty: 10, sapQty: 16 },   // +6 in transit: NOT explained
      { materialId: "p4", sku: "P4", expectedQty: 10, sapQty: 12 },   // +2, no POS movement
    ],
  });

  assertEquals([summary.matched, summary.explained, summary.unexplained], [0, 2, 2]);
  const recs = db.tables.inventory_reconciliations;
  const p1 = recs.find((r) => r.material_id === "p1")!;
  assertEquals([p1.explained_variance, p1.unexplained_variance, p1.status], [4, 0, "EXPLAINED_VARIANCE"]);
  assertEquals([p1.explanation.pos_unposted_sales_qty, p1.explanation.pending_return_qty, p1.explanation.pos_unposted_net_qty], [5, 1, 4]);
  assertEquals(p1.explanation.explained_by, { scrap: 0, pos_net: 4 });
  assertEquals([p1.explanation.pos_cutoff, p1.explanation.pos_cutoff_source], [SAP_POSTING, "SAP"]);
  const p2 = recs.find((r) => r.material_id === "p2")!;
  assertEquals([p2.explained_variance, p2.explanation.pos_unposted_net_qty], [-3, -3]);
  const p3 = recs.find((r) => r.material_id === "p3")!;
  assertEquals([p3.explanation.in_transit_qty, p3.explained_variance, p3.unexplained_variance, p3.status], [6, 0, 6, "UNEXPLAINED_VARIANCE"]);
  const p4 = recs.find((r) => r.material_id === "p4")!;
  assertEquals([p4.explained_variance, p4.unexplained_variance], [0, 2]);
  assertEquals(summary.lines.find((l) => l.sku === "P1")!.pos_unposted_net_qty, 4);

  // The cutoff read from SAP is kept per store.
  const wm = db.tables.sap_pos_posting_watermarks;
  assertEquals(wm.length, 1);
  assertEquals([wm[0].store_id, wm[0].source, wm[0].last_pos_posting_at], [L, "SAP", SAP_POSTING]);
});

Deno.test("when SAP has no POS postings the SAP checkpoint of each item is the cutoff", async () => {
  const CP = "2026-12-01T00:00:00Z";
  const db = fakeDb({
    inventory_position: [
      { tenant_id: T, location_id: L, material_id: "c1", checkpoint_watermark: CP },
      { tenant_id: T, location_id: L, material_id: "c2", checkpoint_watermark: null },
    ],
    inventory_events: [
      ev("c1", "SALE", -3, "2026-12-02T10:00:00Z"),
      ev("c1", "SALE", -8, "2026-11-30T10:00:00Z"),   // before the checkpoint
      ev("c2", "SALE", -4, "2026-12-02T10:00:00Z"),   // no checkpoint: nothing to compare with
    ],
  });
  const summary = await persistReconciliations(db, {
    tenantId: T, locationId: L, plantCode: "1001", source: "test", adapter: sapAdapter(null),
    lines: [
      { materialId: "c1", sku: "C1", expectedQty: 7, sapQty: 10 },
      { materialId: "c2", sku: "C2", expectedQty: 6, sapQty: 10 },
    ],
  });
  assertEquals([summary.explained, summary.unexplained], [1, 1]);
  const recs = db.tables.inventory_reconciliations;
  const c1 = recs.find((r) => r.material_id === "c1")!;
  assertEquals([c1.explained_variance, c1.explanation.pos_cutoff_source, c1.explanation.pos_cutoff], [3, "CHECKPOINT", null]);
  assertEquals(c1.explanation.pos_cutoff_note.includes("SAP receives no POS sales"), true);
  assertEquals(recs.find((r) => r.material_id === "c2")!.unexplained_variance, 4);
  assertEquals(db.tables.sap_pos_posting_watermarks[0].source, "CHECKPOINT");
});

Deno.test("when SAP cannot be read the stored cutoff is used and the explanation says so", async () => {
  const db = fakeDb({
    sap_pos_posting_watermarks: [
      { tenant_id: T, store_id: L, source: "SAP", last_pos_posting_at: SAP_POSTING, checked_at: "2026-12-02T00:00:00Z" },
    ],
    inventory_position: [{ tenant_id: T, location_id: L, material_id: "s1" }],
    inventory_events: [ev("s1", "SALE", -2, "2026-12-02T10:00:00Z")],
  });
  await persistReconciliations(db, {
    tenantId: T, locationId: L, plantCode: "1001", source: "test", adapter: sapAdapter(new Error("HTTP 503")),
    lines: [{ materialId: "s1", sku: "S1", expectedQty: 8, sapQty: 10 }],
  });
  const ex = db.tables.inventory_reconciliations[0].explanation;
  assertEquals([ex.pos_cutoff, ex.pos_cutoff_source, ex.pos_cutoff_stale], [SAP_POSTING, "SAP", true]);
  assertEquals(ex.pos_cutoff_note.includes("HTTP 503"), true);
  // The stored row is not overwritten by a failed read.
  assertEquals(db.tables.sap_pos_posting_watermarks[0].checked_at, "2026-12-02T00:00:00Z");
});
