import { assertEquals } from "jsr:@std/assert@^1";
import { fakeDb } from "./fake-db.ts";
import { decideCountPosting, type CountPostingJob } from "./count-posting.ts";

const T = "00000000-0000-0000-0000-00000000000a";
const S = "00000000-0000-0000-0000-0000000000b1";
const M = "00000000-0000-0000-0000-0000000000c1";
const SAP_POSTING = "2026-12-07T02:00:00Z";
const COUNTED_AT = "2026-12-07T10:00:00Z";

const JOB: CountPostingJob = {
  tenantId: T, storeId: S, plant: "1001", material: "000000000010000001", materialId: M, sku: "SKU1",
  countedQty: 100, countedAt: COUNTED_AT, released: false,
};
const CFG = { defaultStorageLocation: "0001", limitValue: 500 };

function world(over: { stock?: Array<{ storage_location: string; quantity: number }>; latest?: string | null | Error; price?: number | null; extra?: Record<string, any[]> } = {}) {
  const db = fakeDb({
    storage_locations: [
      { tenant_id: T, plant_code: "1001", code: "0001", is_sales_location: false },
      { tenant_id: T, plant_code: "1001", code: "0002", is_sales_location: true },
    ],
    material_master: [{ id: M, tenant_id: T, standard_price: over.price === undefined ? 2 : over.price }],
    inventory_events: [
      { tenant_id: T, location_id: S, material_id: M, event_type: "SALE", quantity_delta: -10, business_timestamp: "2026-12-07T08:00:00Z", sequence_status: "IN_ORDER" },
      { tenant_id: T, location_id: S, material_id: M, event_type: "SALE", quantity_delta: -4, business_timestamp: "2026-12-07T09:00:00Z", sequence_status: "IN_ORDER" },
      { tenant_id: T, location_id: S, material_id: M, event_type: "RETURN", quantity_delta: 1, business_timestamp: "2026-12-07T09:30:00Z", sequence_status: "IN_ORDER" },
      { tenant_id: T, location_id: S, material_id: M, event_type: "SALE", quantity_delta: -6, business_timestamp: "2026-12-07T01:00:00Z", sequence_status: "IN_ORDER" }, // before SAP's posting
      { tenant_id: T, location_id: S, material_id: M, event_type: "SALE", quantity_delta: -3, business_timestamp: "2026-12-07T11:00:00Z", sequence_status: "IN_ORDER" }, // after the count
    ],
    buffered_scraps: [
      { id: "a", sap_plant_code: "1001", sku: "SKU1", quantity: 2, sync_status: "PENDING", created_at: "2026-12-07T09:45:00Z" },
      { id: "b", sap_plant_code: "1001", sku: "SKU1", quantity: 5, sync_status: "PENDING", created_at: "2026-12-07T10:30:00Z" }, // after the count
      { id: "c", sap_plant_code: "1001", sku: "SKU1", quantity: 7, sync_status: "SYNCED", created_at: "2026-12-07T09:00:00Z" },
    ],
    inventory_position: [{ tenant_id: T, location_id: S, material_id: M, checkpoint_watermark: null }],
    ...(over.extra ?? {}),
  });
  const adapter = {
    fetchLatestPosPosting: () => over.latest instanceof Error ? Promise.reject(over.latest) : Promise.resolve(over.latest === undefined ? SAP_POSTING : over.latest),
    fetchUnrestrictedStockByLocation: () => Promise.resolve(over.stock ?? [
      { storage_location: "0001", quantity: 20 },   // other location
      { storage_location: "0002", quantity: 70 },   // the sales location
    ]),
  };
  return { db, adapter };
}

Deno.test("count is adjusted to what SAP has not seen and posted to the sales location net of other locations", async () => {
  const { db, adapter } = world();
  const d = await decideCountPosting(db, adapter, JOB, CFG);
  assertEquals(d.action, "post");
  if (d.action !== "post") return;
  // POS after SAP's posting and before the count: sales 10 + 4, return 1 => net 13. Scrap before the count: 2.
  // counted_for_SAP = 100 + 13 + 2 = 115; other locations 20 => 95 in the sales location 0002.
  assertEquals(d.storageLocation, "0002");
  assertEquals(d.quantity, 95);
  assertEquals(d.details.pos_unposted_net, 13);
  assertEquals([d.details.pos_sales, d.details.pos_returns], [14, 1]);
  assertEquals(d.details.pending_scraps, 2);
  assertEquals(d.details.counted_for_sap, 115);
  assertEquals(d.details.other_locations_qty, 20);
  assertEquals(d.details.sap_plant_total, 90);
  assertEquals(d.details.difference, 25);
  assertEquals(d.details.value, 50);
  assertEquals([d.details.pos_cutoff, d.details.pos_cutoff_source], [SAP_POSTING, "SAP"]);
});

Deno.test("without a flagged sales location the connection's default storage location is used", async () => {
  const { db, adapter } = world({ extra: { storage_locations: [{ tenant_id: T, plant_code: "1001", code: "0001", is_sales_location: false }] } });
  const d = await decideCountPosting(db, adapter, JOB, { ...CFG, defaultStorageLocation: "0001" });
  assertEquals(d.action, "post");
  if (d.action !== "post") return;
  assertEquals(d.storageLocation, "0001");
  assertEquals(d.quantity, 115 - 70);   // the other location is now 0002 (70)
  assertEquals(d.details.target_location_source, "connection_default");
});

Deno.test("a negative target quantity is held, and refused when an administrator has already released it", async () => {
  const { db, adapter } = world({ stock: [{ storage_location: "0001", quantity: 500 }, { storage_location: "0002", quantity: 1 }] });
  const held = await decideCountPosting(db, adapter, JOB, CFG);
  assertEquals(held.action, "hold");
  if (held.action === "hold") {
    assertEquals(held.reasonCode, "NEGATIVE_TARGET_QUANTITY");
    assertEquals(held.details.target_quantity, -385);
  }
  const released = await decideCountPosting(db, adapter, { ...JOB, released: true }, CFG);
  assertEquals(released.action, "refuse");
});

Deno.test("a difference worth more than the limit is held; a released one is not held again", async () => {
  const { db, adapter } = world({ price: 40 });  // 25 units x 40 = 1000 > 500
  const held = await decideCountPosting(db, adapter, JOB, CFG);
  assertEquals(held.action, "hold");
  if (held.action === "hold") {
    assertEquals(held.reasonCode, "VALUE_ABOVE_LIMIT");
    assertEquals([held.details.value, held.details.limit_value, held.details.counted_for_sap], [1000, 500, 115]);
  }
  const released = await decideCountPosting(db, adapter, { ...JOB, released: true }, CFG);
  assertEquals(released.action, "post");
  const raised = await decideCountPosting(db, adapter, JOB, { ...CFG, limitValue: 1000 });
  assertEquals(raised.action, "post");   // equal to the limit is not above it
});

Deno.test("no price means the posting is held, unless nothing differs", async () => {
  const { db, adapter } = world({ price: null });
  const held = await decideCountPosting(db, adapter, JOB, CFG);
  assertEquals(held.action === "hold" && held.reasonCode, "NO_PRICE");
  const same = world({ price: null, stock: [{ storage_location: "0002", quantity: 115 }] });
  const d = await decideCountPosting(same.db, same.adapter, JOB, CFG);
  assertEquals(d.action, "post");
});

Deno.test("when SAP receives no POS postings the count is posted as counted (nothing will be deducted later)", async () => {
  const none = world({ latest: null });
  const d = await decideCountPosting(none.db, none.adapter, JOB, CFG);
  assertEquals(d.action, "post");
  if (d.action !== "post") return;
  assertEquals([d.details.pos_unposted_net, d.details.pos_adjustment], [0, "sap_not_fed_by_pos"]);
  assertEquals(d.details.counted_for_sap, 102);   // 100 counted + 2 pending scrap
});

Deno.test("when SAP's POS posting landed after the count, sales since the count are already in SAP and are subtracted", async () => {
  const w = world({ latest: "2026-12-07T12:00:00Z" });
  const d = await decideCountPosting(w.db, w.adapter, JOB, CFG);
  assertEquals(d.action, "post");
  if (d.action !== "post") return;
  // Only the 11:00 sale of 3 lies between the count (10:00) and SAP's posting (12:00).
  assertEquals([d.details.pos_unposted_net, d.details.pos_adjustment], [-3, "posted_after_count"]);
  assertEquals(d.details.counted_for_sap, 99);    // 100 - 3 + 2 pending scrap
});

Deno.test("when SAP's last POS posting cannot be read now the posting is held, not guessed", async () => {
  const w = world({ latest: new Error("HTTP 503"), extra: { sap_pos_posting_watermarks: [
    { tenant_id: T, store_id: S, source: "SAP", last_pos_posting_at: "2026-12-06T02:00:00Z", checked_at: "2026-12-06T03:00:00Z" },
  ] } });
  const d = await decideCountPosting(w.db, w.adapter, JOB, CFG);
  assertEquals(d.action === "hold" && d.reasonCode, "POS_CUTOFF_STALE");
});
