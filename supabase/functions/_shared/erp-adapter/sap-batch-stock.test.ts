import { assertEquals, assert } from "jsr:@std/assert@^1";
import { SAPAdapter } from "./sap-adapter.ts";

const STOCK_ROWS = [
  { Material: "000000000010000001", Plant: "1001", StorageLocation: "0001", Batch: "B-100", InventoryStockType: "01", InventorySpecialStockType: "", MatlWrhsStkQtyInMatlBaseUnit: "40.000", MaterialBaseUnit: "EA" },
  { Material: "000000000010000001", Plant: "1001", StorageLocation: "0002", Batch: "B-100", InventoryStockType: "01", InventorySpecialStockType: "", MatlWrhsStkQtyInMatlBaseUnit: "8.000", MaterialBaseUnit: "EA" },
  { Material: "000000000010000001", Plant: "1001", StorageLocation: "0001", Batch: "B-200", InventoryStockType: "07", InventorySpecialStockType: "", MatlWrhsStkQtyInMatlBaseUnit: "5.000", MaterialBaseUnit: "EA" },
  // No batch: not a batch-managed item.
  { Material: "MAT-2", Plant: "1001", StorageLocation: "0001", Batch: "", InventoryStockType: "01", InventorySpecialStockType: "", MatlWrhsStkQtyInMatlBaseUnit: "9" },
  // Special stock (consignment) is not the plant's own stock.
  { Material: "MAT-3", Plant: "1001", StorageLocation: "0001", Batch: "B-300", InventoryStockType: "01", InventorySpecialStockType: "K", MatlWrhsStkQtyInMatlBaseUnit: "2" },
];

const BATCH_ROWS = [
  { Material: "000000000010000001", BatchIdentifyingPlant: "1001", Batch: "B-100", ShelfLifeExpirationDate: "/Date(1798675200000)/", ManufactureDate: "/Date(1767225600000)/" },
  { Material: "000000000010000001", BatchIdentifyingPlant: "", Batch: "B-200", ShelfLifeExpirationDate: null, ManufactureDate: null },
];

function adapterWithStub(urls: string[], rows: unknown[]) {
  const adapter = new SAPAdapter({
    base_url: "https://sap.example.test",
    auth_config: {},
    metadata: {},
  } as any);
  (adapter as any).getAccessToken = async () => "test-token";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return new Response(JSON.stringify({ d: { results: rows } }), { status: 200 });
  }) as typeof fetch;
  return { adapter, restore: () => { globalThis.fetch = realFetch; } };
}

Deno.test("batch stock keeps only batch rows of own stock, with stock type", async () => {
  const urls: string[] = [];
  const { adapter, restore } = adapterWithStub(urls, STOCK_ROWS);
  try {
    const rows = await adapter.fetchBatchStock("1001");
    assert(urls[0].includes("/API_MATERIAL_STOCK_SRV/A_MatlStkInAcctMod?"), urls[0]);
    assert(urls[0].includes(encodeURIComponent("Plant eq '1001'")), urls[0]);
    assertEquals(rows.length, 3);
    assertEquals(rows[0], {
      sku: "000000000010000001", erp_plant: "1001", erp_storage_location: "0001",
      batch_number: "B-100", stock_type: "01", quantity: 40, uom: "EA",
    });
    assertEquals(rows[2].stock_type, "07");
    assertEquals(rows[2].quantity, 5);
  } finally {
    restore();
  }
});

Deno.test("batch expiry reads A_Batch and filters by material chunk and plant", async () => {
  const urls: string[] = [];
  const { adapter, restore } = adapterWithStub(urls, BATCH_ROWS);
  try {
    const materials = Array.from({ length: 25 }, (_, i) => `M${i}`);
    const rows = await adapter.fetchBatchExpiry([...materials, "M0", ""], "1001");
    // 25 distinct materials -> two chunks of at most 20.
    assertEquals(urls.length, 2);
    assert(urls[0].includes("/API_BATCH_SRV/A_Batch?"), urls[0]);
    const filter0 = decodeURIComponent(urls[0].split("$filter=")[1]);
    assert(filter0.includes("Material eq 'M0'") && filter0.includes("Material eq 'M19'") && !filter0.includes("Material eq 'M20'"), filter0);
    assert(filter0.includes("BatchIdentifyingPlant eq '1001' or BatchIdentifyingPlant eq ''"), filter0);
    const filter1 = decodeURIComponent(urls[1].split("$filter=")[1]);
    assert(filter1.includes("Material eq 'M24'"), filter1);
    assertEquals(rows.length, 4);
    assertEquals(rows[0].batch_number, "B-100");
    assertEquals(rows[0].shelf_life_expiration_date, "/Date(1798675200000)/");
    assertEquals(rows[1].shelf_life_expiration_date, undefined);
    assertEquals(rows[1].erp_plant, "");
  } finally {
    restore();
  }
});

Deno.test("batch expiry with no materials makes no SAP call", async () => {
  const urls: string[] = [];
  const { adapter, restore } = adapterWithStub(urls, BATCH_ROWS);
  try {
    assertEquals(await adapter.fetchBatchExpiry([], "1001"), []);
    assertEquals(urls.length, 0);
  } finally {
    restore();
  }
});

Deno.test("odata literal quotes are doubled in the filter", async () => {
  const urls: string[] = [];
  const { adapter, restore } = adapterWithStub(urls, []);
  try {
    await adapter.fetchBatchExpiry(["A'B"], "1001");
    assert(decodeURIComponent(urls[0].split("$filter=")[1]).includes("Material eq 'A''B'"), urls[0]);
  } finally {
    restore();
  }
});
