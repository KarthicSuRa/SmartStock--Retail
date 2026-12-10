import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { SAPAdapter } from "./sap-adapter.ts";
import { NonRetryableError, SapWriteNotAllowedError, isNonRetryable } from "./errors.ts";

/** An adapter whose every fetch is recorded; the policy must stop writes before any fetch. */
function setup(metadata: Record<string, unknown>) {
  const calls: string[] = [];
  const adapter = new SAPAdapter({
    base_url: "https://sap.example.test",
    auth_config: {},
    metadata: { plant_map: { "1001": "1001" }, sap_defaults: { companyCode: "1000", purchasingGroup: "001" }, ...metadata },
  } as any);
  (adapter as any).getAccessToken = async () => "test-token";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers["X-CSRF-Token"] === "Fetch") {
      return new Response("", { status: 200, headers: { "x-csrf-token": "tok" } });
    }
    calls.push(`${init?.method ?? "GET"} ${String(input)}`);
    return new Response(JSON.stringify({ d: { PurchaseRequisition: "10000001" } }), { status: 201 });
  }) as typeof fetch;
  return { adapter, calls, restore: () => { globalThis.fetch = realFetch; } };
}

const PO = { po_type: "NB", items: [{ sku: "M1", quantity: 1, uom: "EA" }] } as any;
const MOVE = { sku: "M1", quantity: 1, uom: "EA", movement_type: "GOODS_RECEIPT" } as any;
const PI = {
  idempotency_key: "PI-1", reference: "PI1", plant: "1001", storage_location: "0001",
  material: "M1", counted_qty: 1, uom: "EA", expected_qty: 1,
} as any;
const PR = { pr_id: "pr-1", items: [{ sku: "M1", plant: "1001", quantity_requested: 5, uom: "EA" }] } as any;

Deno.test("default policy refuses PO, emergency PO, goods movements and PI before any SAP call", async () => {
  const { adapter, calls, restore } = setup({});
  try {
    for (const run of [
      () => adapter.postPurchaseOrder(PO),
      () => adapter.postEmergencyPO(PO),
      () => adapter.postInventoryMovements([MOVE]),
      () => adapter.postInventoryMovements([]),
      () => adapter.postPhysicalInventoryDifference(PI),
    ]) {
      const err = await assertRejects(run, SapWriteNotAllowedError);
      assert(err.message.includes("only purchase requisitions"));
      assert(err.message.includes("metadata.sap_write_policy.allow"));
      assert(err instanceof NonRetryableError);
      assert(isNonRetryable(err));
    }
    assertEquals(calls, []);
  } finally { restore(); }
});

Deno.test("default policy allows purchase requisitions (single and batch)", async () => {
  const { adapter, calls, restore } = setup({});
  try {
    const one = await adapter.postPurchaseRequisition(PR);
    assertEquals(one.erp_pr_number, "10000001");
    assert(calls.length >= 1);
    // The batch guard passes; an empty batch makes no call.
    await adapter.executeBatchPR([]);
  } finally { restore(); }
});

Deno.test("an explicit allow list replaces the default and can widen it", async () => {
  const none = setup({ sap_write_policy: { allow: [] } });
  try {
    await assertRejects(() => none.adapter.postPurchaseRequisition(PR), SapWriteNotAllowedError);
    await assertRejects(() => none.adapter.executeBatchPR([]), SapWriteNotAllowedError);
  } finally { none.restore(); }

  const wide = setup({ sap_write_policy: { allow: ["PURCHASE_REQUISITION", "PURCHASE_ORDER"] } });
  try {
    await assertRejects(() => wide.adapter.postInventoryMovements([MOVE]), SapWriteNotAllowedError);
    // PURCHASE_ORDER is allowed, so the guard passes (the call may still fail on its own merits).
    try { await wide.adapter.postPurchaseOrder(PO); } catch (err) { assert(!(err instanceof SapWriteNotAllowedError)); }
  } finally { wide.restore(); }
});

import { allowedSapWrites, assertSapWriteAllowed, writeKindForOperation } from "./write-policy.ts";

Deno.test("write policy helper: default, explicit list, and outbox operation mapping", () => {
  assertEquals(allowedSapWrites(undefined), ["PURCHASE_REQUISITION"]);
  assertEquals(allowedSapWrites({ sap_write_policy: { allow: ["GOODS_MOVEMENT"] } }), ["GOODS_MOVEMENT"]);
  assertSapWriteAllowed({}, "PURCHASE_REQUISITION");
  let threw: unknown;
  try { assertSapWriteAllowed({}, "GOODS_MOVEMENT"); } catch (e) { threw = e; }
  assert(threw instanceof SapWriteNotAllowedError);
  assertEquals(writeKindForOperation("POST_GOODS_ISSUE_551"), "GOODS_MOVEMENT");
  assertEquals(writeKindForOperation("CREATE_STO_UB"), "PURCHASE_ORDER");
  assertEquals(writeKindForOperation("POST_PHYSICAL_INVENTORY_DIFF"), "PHYSICAL_INVENTORY");
  assertEquals(writeKindForOperation("SOMETHING_ELSE"), null);
});
