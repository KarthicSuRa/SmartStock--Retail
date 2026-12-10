import { assertEquals, assert } from "jsr:@std/assert@^1";
import { SAPAdapter } from "./sap-adapter.ts";

// A_MatlStkInAcctMod returns one row per material / storage location / stock
// type. Quantities arrive as strings (OData V2 Edm.Decimal).
const ROWS = [
  { Material: "000000000010000001", Plant: "1001", StorageLocation: "0001", InventoryStockType: "01", MatlWrhsStkQtyInMatlBaseUnit: "40.000" },
  { Material: "000000000010000001", Plant: "1001", StorageLocation: "0002", InventoryStockType: "01", MatlWrhsStkQtyInMatlBaseUnit: "8.000" },
  { Material: "000000000010000001", Plant: "1001", StorageLocation: "0001", InventoryStockType: "07", MatlWrhsStkQtyInMatlBaseUnit: "5.000" },
  { Material: "MAT-2", Plant: "1001", StorageLocation: "0001", InventoryStockType: "02", MatlWrhsStkQtyInMatlBaseUnit: "3" },
];

function adapterWithStub(urls: string[]) {
  const adapter = new SAPAdapter({
    base_url: "https://sap.example.test",
    auth_config: {},
    metadata: { plant_map: { "1001": "1001" } },
  } as any);
  (adapter as any).getAccessToken = async () => "test-token";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ d: { results: ROWS } }), { status: 200 });
  }) as typeof fetch;
  return { adapter, restore: () => { globalThis.fetch = realFetch; } };
}

Deno.test("stock baselines read A_MatlStkInAcctMod and keep quantities", async () => {
  const urls: string[] = [];
  const { adapter, restore } = adapterWithStub(urls);
  try {
    const rows = await adapter.fetchStockBaselines("1001");
    assert(urls[0].includes("/A_MatlStkInAcctMod?"), urls[0]);
    assert(!urls[0].includes("A_MaterialStock"), urls[0]);
    assertEquals(rows.length, 4);
    assertEquals(rows[0].quantity_unrestricted, 40);
    assertEquals(rows[2].quantity_blocked, 5);
    assertEquals(rows[3].quantity_in_quality_inspection, 3);
  } finally {
    restore();
  }
});

Deno.test("reconcileStock sums unrestricted stock per material", async () => {
  const { adapter, restore } = adapterWithStub([]);
  try {
    const result = await adapter.reconcileStock("1001");
    assertEquals(result.erp_total, 48);
    assertEquals(result.discrepancies, [
      { sku: "000000000010000001", erp_qty: 48, local_qty: 0, diff: 0 },
      { sku: "MAT-2", erp_qty: 0, local_qty: 0, diff: 0 },
    ]);
  } finally {
    restore();
  }
});
