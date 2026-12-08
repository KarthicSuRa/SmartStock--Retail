import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { SAPAdapter } from "./sap-adapter.ts";
import { MockAdapter } from "./mock-adapter.ts";
import { OutcomeUnknownError, NonRetryableError } from "./errors.ts";

const ITEM = {
  idempotency_key: "PI-11111111-2222-3333-4444-555555555555",
  reference: "PI1111111122223333",
  plant: "1001",
  storage_location: "0001",
  material: "000000000010000001",
  counted_qty: 12,
  uom: "EA",
  expected_qty: 9,
};

interface Call { method: string; url: string; body?: any; headers: Record<string, string> }

/** Stubs fetch. `respond` gets each non-CSRF call and returns the SAP response (or throws). */
function setup(respond: (call: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const adapter = new SAPAdapter({
    base_url: "https://sap.example.test",
    auth_config: {},
    metadata: { sap_write_policy: { allow: ["PHYSICAL_INVENTORY"] } },
  } as any);
  (adapter as any).getAccessToken = async () => "test-token";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    // CSRF handshake: GET <service root>/ with X-CSRF-Token: Fetch
    if (headers["X-CSRF-Token"] === "Fetch") {
      return new Response("", { status: 200, headers: { "x-csrf-token": "tok" } });
    }
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      body: typeof init?.body === "string" && init.body ? JSON.parse(init.body) : undefined,
      headers,
    };
    calls.push(call);
    return await respond(call, calls.length);
  }) as typeof fetch;
  return { adapter, calls, restore: () => { globalThis.fetch = realFetch; } };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

Deno.test("PI posting: create, enter count, post differences, in that order", async () => {
  const { adapter, calls, restore } = setup((c) => {
    if (c.method === "POST" && c.url.includes("/A_PhysInventoryDocHeader")) {
      return json({ d: { PhysicalInventoryDocument: "0100000042", FiscalYear: "2026",
        to_PhysicalInventoryDocumentItem: { results: [{ PhysicalInventoryDocumentItem: "001" }] } } }, 201);
    }
    if (c.method === "PATCH") return new Response(null, { status: 204 });
    if (c.url.includes("/PostDifferences")) return json({ d: { PhysicalInventoryDocument: "0100000042" } });
    if (c.method === "GET") return json({ d: { MaterialDocument: "4900000007", MaterialDocumentYear: "2026" } });
    return new Response("unexpected", { status: 500 });
  });
  try {
    const result = await adapter.postPhysicalInventoryDifference(ITEM);
    assertEquals(result.success, true);
    assertEquals(result.document_number, "0100000042");
    assertEquals(result.fiscal_year, "2026");
    assertEquals(result.material_document, "4900000007");

    assertEquals(calls.length, 5);
    // 1. create
    assertEquals(calls[0].method, "POST");
    assert(calls[0].url.includes("API_PHYSICAL_INVENTORY_DOC_SRV/A_PhysInventoryDocHeader"), calls[0].url);
    assertEquals(calls[0].body.Plant, "1001");
    assertEquals(calls[0].body.StorageLocation, "0001");
    assertEquals(calls[0].body.to_PhysicalInventoryDocumentItem.results[0].Material, "000000000010000001");
    // 2a. read the item (for its ETag)
    assertEquals(calls[1].method, "GET");
    assert(calls[1].url.includes("A_PhysInventoryDocItem(FiscalYear='2026',PhysicalInventoryDocument='0100000042',PhysicalInventoryDocumentItem='001')"), calls[1].url);
    // 2b. count; this stub returns no ETag, so If-Match falls back to '*'
    assertEquals(calls[2].method, "PATCH");
    assert(calls[2].url.includes("A_PhysInventoryDocItem(FiscalYear='2026',PhysicalInventoryDocument='0100000042',PhysicalInventoryDocumentItem='001')"), calls[2].url);
    assertEquals(calls[2].body.QuantityInUnitOfEntry, "12.000");
    assertEquals(calls[2].body.UnitOfEntry, "EA");
    assertEquals(calls[2].body.PhysicalInventoryItemIsCounted, true);
    assertEquals(calls[2].body.PhysicalInventoryItemIsZero, undefined);
    assertEquals(calls[2].headers["If-Match"], "*");
    assertEquals(calls[2].headers["X-CSRF-Token"], "tok");
    // 3. post
    assertEquals(calls[3].method, "POST");
    assert(calls[3].url.includes("/PostDifferences?FiscalYear='2026'&PhysicalInventoryDocument='0100000042'"), calls[3].url);
  } finally {
    restore();
  }
});

Deno.test("PI posting: a created document without a number is a failure, never a success", async () => {
  const { adapter, restore } = setup(() => json({ d: {} }, 201));
  try {
    const err = await assertRejects(() => adapter.postPhysicalInventoryDifference(ITEM), OutcomeUnknownError);
    assert(String(err).includes("no document number"));
  } finally {
    restore();
  }
});

Deno.test("PI posting: SAP rejection on create is non-retryable and posts nothing further", async () => {
  const { adapter, calls, restore } = setup(() =>
    json({ error: { message: { value: "Material is not maintained in storage location" } } }, 400));
  try {
    const err = await assertRejects(() => adapter.postPhysicalInventoryDifference(ITEM), NonRetryableError);
    assert(String(err).includes("Material is not maintained"));
    assertEquals(calls.length, 1);
  } finally {
    restore();
  }
});

Deno.test("PI posting: failure after the document exists is non-retryable and names the document", async () => {
  const { adapter, restore } = setup((c) => {
    if (c.method === "POST" && c.url.includes("/A_PhysInventoryDocHeader")) {
      return json({ d: { PhysicalInventoryDocument: "0100000043", FiscalYear: "2026",
        to_PhysicalInventoryDocumentItem: { results: [{ PhysicalInventoryDocumentItem: "001" }] } } }, 201);
    }
    return json({ error: { message: { value: "Document is locked" } } }, 409);
  });
  try {
    const err = await assertRejects(() => adapter.postPhysicalInventoryDifference(ITEM), NonRetryableError);
    assert(String(err).includes("0100000043"), String(err));
    assert(!(err instanceof OutcomeUnknownError));
  } finally {
    restore();
  }
});

Deno.test("PI posting: a dropped connection is outcome-unknown", async () => {
  const { adapter, restore } = setup(() => { throw new TypeError("connection reset"); });
  try {
    await assertRejects(() => adapter.postPhysicalInventoryDifference(ITEM), OutcomeUnknownError);
  } finally {
    restore();
  }
});

Deno.test("PI posting: HTTP 5xx on the difference step is outcome-unknown", async () => {
  const { adapter, restore } = setup((c) => {
    if (c.method === "POST" && c.url.includes("/A_PhysInventoryDocHeader")) {
      return json({ d: { PhysicalInventoryDocument: "0100000044", FiscalYear: "2026",
        to_PhysicalInventoryDocumentItem: { results: [{ PhysicalInventoryDocumentItem: "001" }] } } }, 201);
    }
    if (c.method === "GET") return json({ d: {} });
    if (c.method === "PATCH") return new Response(null, { status: 204 });
    return new Response("gateway timeout", { status: 504 });
  });
  try {
    await assertRejects(() => adapter.postPhysicalInventoryDifference(ITEM), OutcomeUnknownError);
  } finally {
    restore();
  }
});

Deno.test("PI posting: incomplete input is refused before any request", async () => {
  const { adapter, calls, restore } = setup(() => json({}));
  try {
    const result = await adapter.postPhysicalInventoryDifference({ ...ITEM, storage_location: "" });
    assertEquals(result.success, false);
    assert(result.errors![0].includes("storage location"));
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

Deno.test("mock adapter is simulated and returns no SAP document number", async () => {
  const mock = new MockAdapter({ erp_type: "mock" } as any);
  const result = await mock.postPhysicalInventoryDifference(ITEM);
  assertEquals(result.success, true);
  assertEquals(result.simulated, true);
  assertEquals(result.document_number, undefined);
});

function piResponder(opts: { etagHeader?: string; etagBody?: string; itemReadStatus?: number }) {
  return (c: Call) => {
    if (c.method === "POST" && c.url.includes("/A_PhysInventoryDocHeader")) {
      return json({ d: { PhysicalInventoryDocument: "0100000045", FiscalYear: "2026",
        to_PhysicalInventoryDocumentItem: { results: [{ PhysicalInventoryDocumentItem: "001" }] } } }, 201);
    }
    if (c.method === "PATCH") return new Response(null, { status: 204 });
    if (c.url.includes("/PostDifferences")) return json({ d: {} });
    if (c.method === "GET" && c.url.includes("$select=MaterialDocument")) return json({ d: { MaterialDocument: "4900000008", MaterialDocumentYear: "2026" } });
    if (c.method === "GET") {
      if (opts.itemReadStatus) return new Response("boom", { status: opts.itemReadStatus });
      return new Response(JSON.stringify({ d: { __metadata: opts.etagBody ? { etag: opts.etagBody } : {} } }), {
        status: 200, headers: opts.etagHeader ? { etag: opts.etagHeader } : {},
      });
    }
    return new Response("unexpected", { status: 500 });
  };
}

Deno.test("PI posting: the item's ETag header is sent in If-Match", async () => {
  const { adapter, calls, restore } = setup(piResponder({ etagHeader: 'W/"20261208"' }));
  try {
    await adapter.postPhysicalInventoryDifference(ITEM);
    assertEquals(calls.find((c) => c.method === "PATCH")!.headers["If-Match"], 'W/"20261208"');
  } finally {
    restore();
  }
});

Deno.test("PI posting: the ETag in the entity metadata is used when there is no header", async () => {
  const { adapter, calls, restore } = setup(piResponder({ etagBody: 'W/"meta-1"' }));
  try {
    await adapter.postPhysicalInventoryDifference(ITEM);
    assertEquals(calls.find((c) => c.method === "PATCH")!.headers["If-Match"], 'W/"meta-1"');
  } finally {
    restore();
  }
});

Deno.test("PI posting: a zero count sends the zero flag with quantity 0", async () => {
  const { adapter, calls, restore } = setup(piResponder({}));
  try {
    await adapter.postPhysicalInventoryDifference({ ...ITEM, counted_qty: 0 });
    const patch = calls.find((c) => c.method === "PATCH")!;
    assertEquals(patch.body.PhysicalInventoryItemIsZero, true);
    assertEquals(patch.body.QuantityInUnitOfEntry, "0.000");
  } finally {
    restore();
  }
});

Deno.test("PI posting: if the item cannot be read before the count, nothing more is written and the document is named", async () => {
  const { adapter, calls, restore } = setup(piResponder({ itemReadStatus: 404 }));
  try {
    const err = await assertRejects(() => adapter.postPhysicalInventoryDifference(ITEM), NonRetryableError);
    assert(String(err).includes("0100000045"), String(err));
    assertEquals(calls.some((c) => c.method === "PATCH"), false);
  } finally {
    restore();
  }
});

// ---- POS cutoff and per-location stock ----------------------------------

Deno.test("fetchLatestPosPosting: latest 251/252 document of the plant, with its creation time", async () => {
  const { adapter, calls, restore } = setup((c) => {
    if (c.url.includes("/A_MaterialDocumentItem")) {
      return json({ d: { results: [
        // 2026-12-07 00:00 UTC = 1796601600000
        { MaterialDocumentYear: "2026", MaterialDocument: "4900000100", PostingDate: "/Date(1796601600000)/" },
        { MaterialDocumentYear: "2026", MaterialDocument: "4900000101", PostingDate: "/Date(1796601600000)/" },
        { MaterialDocumentYear: "2026", MaterialDocument: "4900000050", PostingDate: "/Date(1796515200000)/" },
      ] } });
    }
    if (c.url.includes("/A_MaterialDocumentHeader")) {
      return json({ d: { results: [
        { MaterialDocument: "4900000100", MaterialDocumentYear: "2026", CreationDate: "/Date(1796601600000)/", CreationTime: "PT02H10M05S" },
        { MaterialDocument: "4900000101", MaterialDocumentYear: "2026", CreationDate: "/Date(1796601600000)/", CreationTime: "PT03H30M00S" },
      ] } });
    }
    return new Response("unexpected", { status: 500 });
  });
  try {
    const at = await adapter.fetchLatestPosPosting("1001");
    assertEquals(at, "2026-12-07T03:30:00.000Z");
    // The same wall-clock time on a system running in Amsterdam (UTC+1 in December).
    (adapter as any).config.metadata = { sap_defaults: { systemTimeZone: "Europe/Amsterdam" } };
    assertEquals(await adapter.fetchLatestPosPosting("1001"), "2026-12-07T02:30:00.000Z");
    const items = decodeURIComponent(calls[0].url);
    assert(items.includes("Plant eq '1001'"), items);
    assert(items.includes("GoodsMovementType eq '251'") && items.includes("GoodsMovementType eq '252'"), items);
    assert(items.includes("$orderby=PostingDate desc"), items);
    const headers = decodeURIComponent(calls[1].url);
    assert(headers.includes("MaterialDocument eq '4900000100'") && !headers.includes("4900000050"), headers);
  } finally {
    restore();
  }
});

Deno.test("fetchLatestPosPosting: null when SAP has no POS document at the plant", async () => {
  const { adapter, restore } = setup(() => json({ d: { results: [] } }));
  try {
    assertEquals(await adapter.fetchLatestPosPosting("1001"), null);
  } finally {
    restore();
  }
});

Deno.test("fetchLatestPosPosting: no creation time from SAP is an error, not a guessed time", async () => {
  const { adapter, restore } = setup((c) =>
    c.url.includes("/A_MaterialDocumentItem")
      ? json({ d: { results: [{ MaterialDocumentYear: "2026", MaterialDocument: "4900000100", PostingDate: "/Date(1796601600000)/" }] } })
      : json({ d: { results: [{ MaterialDocument: "4900000100", MaterialDocumentYear: "2026" }] } }));
  try {
    const err = await assertRejects(() => adapter.fetchLatestPosPosting("1001"), NonRetryableError);
    assert(String(err).includes("creation time"), String(err));
  } finally {
    restore();
  }
});

Deno.test("fetchUnrestrictedStockByLocation: sums unrestricted rows per storage location", async () => {
  const { adapter, calls, restore } = setup(() => json({ d: { results: [
    { Material: "000000000010000001", Plant: "1001", StorageLocation: "0001", InventoryStockType: "01", MatlWrhsStkQtyInMatlBaseUnit: "40.000" },
    { Material: "000000000010000001", Plant: "1001", StorageLocation: "0001", InventoryStockType: "01", Batch: "B2", MatlWrhsStkQtyInMatlBaseUnit: "2.500" },
    { Material: "000000000010000001", Plant: "1001", StorageLocation: "0002", InventoryStockType: "01", MatlWrhsStkQtyInMatlBaseUnit: "8.000" },
  ] } }));
  try {
    const rows = await adapter.fetchUnrestrictedStockByLocation("1001", "000000000010000001");
    assertEquals(rows, [
      { storage_location: "0001", quantity: 42.5 },
      { storage_location: "0002", quantity: 8 },
    ]);
    const url = decodeURIComponent(calls[0].url);
    assert(url.includes("A_MatlStkInAcctMod"), url);
    assert(url.includes("Plant eq '1001'") && url.includes("Material eq '000000000010000001'") && url.includes("InventoryStockType eq '01'"), url);
    // Unpadded form too, so a format mismatch cannot read as zero stock.
    assert(url.includes("Material eq '10000001'"), url);
  } finally {
    restore();
  }
});

Deno.test("fetchUnrestrictedStockByLocation: refuses a material that could alter the filter", async () => {
  const { adapter, calls, restore } = setup(() => json({ d: { results: [] } }));
  try {
    await assertRejects(() => adapter.fetchUnrestrictedStockByLocation("1001", "X' or '1' eq '1"), NonRetryableError);
    assertEquals(calls.length, 0);
  } finally {
    restore();
  }
});

Deno.test("mock adapter has no POS postings and no per-location stock", async () => {
  const mock = new MockAdapter({ erp_type: "mock" } as any);
  assertEquals(await mock.fetchLatestPosPosting("1001"), null);
  assertEquals(await mock.fetchUnrestrictedStockByLocation("1001", "M"), []);
});
