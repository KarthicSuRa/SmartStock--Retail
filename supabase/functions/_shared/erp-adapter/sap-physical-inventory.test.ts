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
    metadata: {},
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

    assertEquals(calls.length, 4);
    // 1. create
    assertEquals(calls[0].method, "POST");
    assert(calls[0].url.includes("API_PHYSICAL_INVENTORY_DOC_SRV/A_PhysInventoryDocHeader"), calls[0].url);
    assertEquals(calls[0].body.Plant, "1001");
    assertEquals(calls[0].body.StorageLocation, "0001");
    assertEquals(calls[0].body.to_PhysicalInventoryDocumentItem.results[0].Material, "000000000010000001");
    // 2. count
    assertEquals(calls[1].method, "PATCH");
    assert(calls[1].url.includes("A_PhysInventoryDocItem(FiscalYear='2026',PhysicalInventoryDocument='0100000042',PhysicalInventoryDocumentItem='001')"), calls[1].url);
    assertEquals(calls[1].body.QuantityInUnitOfEntry, "12.000");
    assertEquals(calls[1].body.UnitOfEntry, "EA");
    assertEquals(calls[1].body.PhysicalInventoryItemIsCounted, true);
    assertEquals(calls[1].headers["X-CSRF-Token"], "tok");
    // 3. post
    assertEquals(calls[2].method, "POST");
    assert(calls[2].url.includes("/PostDifferences?FiscalYear='2026'&PhysicalInventoryDocument='0100000042'"), calls[2].url);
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
