import { assertEquals } from "jsr:@std/assert@^1";
import { mplusSignature } from "./webhook-security.ts";
import { parseProviderPayload } from "./provider-webhooks.ts";
import { MplusPOSMapper } from "./connectors/mplus/mplus-mapper.ts";
import { SquarePOSMapper } from "./connectors/square/square-mapper.ts";
import { LightspeedPOSMapper } from "./connectors/lightspeed/lightspeed-mapper.ts";
import { ShopifyPOSMapper } from "./connectors/shopify/shopify-mapper.ts";
import { POSTransactionReducer } from "./transaction-reducer.ts";
import { pollZettle } from "./polling/zettle.ts";
import { pollSumUp } from "./polling/sumup.ts";
import { pollLightspeedR } from "./polling/lightspeed-r.ts";
import { pollWindow } from "./polling/run.ts";

// deno-lint-ignore no-explicit-any
type Any = any;
const context = { tenant_id: "t", store_id: "s", pos_config_id: "c", currency: "EUR" } as Any;
const raw = (payload: Any, event_type = "sale") =>
  ({ payload, event_type, source_event_id: "X1", source_system: "POS", received_at: "2026-01-02T10:00:00Z" }) as Any;
const effect = async (mapper: Any, payload: Any, type?: string) =>
  POSTransactionReducer.computeTargetEffect(await mapper.toCanonicalTransaction(raw(payload, type), context));
/** Line quantities by vendor code, returns positive. */
const signed = (lines: Any[]) => lines.map((l) => [l.source_sku, l.line_type === "RETURN" ? l.quantity : -l.quantity]);

Deno.test("Mplus signature matches the documentation's example", async () => {
  assertEquals(
    await mplusSignature("test", "eFc5HrxwLbONJ+EYXrbHB+a9HueYIQzotgKRLRVAfx0="),
    "EBFFIb5qPH/teEFmjtwcIj6h80cl+X1DUy62D46tnu8=",
  );
});

Deno.test("Mplus: sale, return line, text line and credit", async () => {
  const session = { sessionId: "S1", lines: [
    { articleNumber: 7, barcode: "871", quantity: 2 }, { articleNumber: 8, quantity: -1 }, { text: "note" },
  ] };
  const sold = await new MplusPOSMapper().toCanonicalTransaction(raw({ session }, "completeSession"), context);
  assertEquals(signed(sold.lines), [["871", -2], ["8", 1]]);
  const credited = await new MplusPOSMapper().toCanonicalTransaction(raw({ session }, "creditSession"), context);
  assertEquals(signed(credited.lines), [["871", 2], ["8", 1]]);
});

Deno.test("Square: returned items come back and a refund notice moves no stock", async () => {
  const order = { state: "COMPLETED", returns: [{ return_line_items: [{ catalog_object_id: "A", quantity: "2" }] }] };
  const txn = await new SquarePOSMapper().toCanonicalTransaction(raw({ order }, "order.updated"), context);
  assertEquals([txn.transaction_type, signed(txn.lines)], ["RETURN", [["A", 2]]]);

  const notice = { type: "refund.created", data: { id: "R1", object: { refund: { id: "R1", order_id: "O1" } } } };
  const envelope = await parseProviderPayload("square", JSON.stringify(notice), new Headers(), { config: {} } as Any);
  assertEquals(envelope.source_event_id, "refund-R1");
  assertEquals((await new SquarePOSMapper().toCanonicalTransaction(envelope, context)).lines, []);
});

Deno.test("Lightspeed X: stock moves once the goods have left", async () => {
  const sale = (status: string) => ({ status, register_sale_products: [{ product_id: "p", quantity: 1 }] });
  for (const status of ["CLOSED", "ONACCOUNT", "ONACCOUNT_CLOSED", "LAYBY_CLOSED", "PICKED_UP_CLOSED"]) {
    assertEquals(await effect(new LightspeedPOSMapper(), sale(status)), { p: -1 }, status);
  }
  for (const status of ["SAVED", "LAYBY", "AWAITING_PICKUP", "VOIDED"]) {
    assertEquals(await effect(new LightspeedPOSMapper(), sale(status)), {}, status);
  }
});

Deno.test("Shopify test orders sell nothing", async () => {
  const order = { financial_status: "paid", line_items: [{ sku: "A", quantity: 1 }] };
  assertEquals(await effect(new ShopifyPOSMapper(), order, "orders/paid"), { A: -1 });
  assertEquals(await effect(new ShopifyPOSMapper(), { ...order, test: true }, "orders/paid"), {});
});

const fakeFetch = (replies: Record<string, unknown>) => ((input: Any) => {
  const key = Object.keys(replies).find((k) => String(input).includes(k));
  return Promise.resolve(new Response(JSON.stringify(replies[key!] ?? {}), { status: key ? 200 : 404 }));
}) as typeof fetch;

const poll = (config: Record<string, unknown>, replies: Record<string, unknown>, saved: string[] = []) => ({
  config: { id: "c", tenant_id: "t", store_id: "s", pos_type: "x", ...config } as Any,
  since: new Date("2026-01-01T00:00:00Z"), until: new Date("2026-01-03T00:00:00Z"), limit: 40,
  fetch: fakeFetch(replies),
  saveCredential: (value: string) => Promise.resolve(void saved.push(value)),
});

Deno.test("Zettle: sales and refunds, custom amounts left out", async () => {
  const purchases = [
    { purchaseUUID1: "a", timestamp: "2026-01-02T10:00:00.000+0000", products: [
      { sku: "A", quantity: "2", type: "PRODUCT" }, { quantity: "1", type: "CUSTOM_AMOUNT" },
    ] },
    { purchaseUUID1: "b", timestamp: "2026-01-02T11:00:00.000+0000", refund: true, products: [{ sku: "A", quantity: "-1" }] },
  ];
  const { sales } = await pollZettle(poll(
    { api_key: "k", config: { client_id: "i" } },
    { "oauth.zettle.com": { access_token: "t" }, "purchases/v2": { purchases } },
  ));
  assertEquals(sales.map((x) => signed(x.canonical.lines)), [[["A", -2]], [["A", 1]]]);
});

Deno.test("SumUp: catalogue lines only, oldest sale first", async () => {
  const { sales } = await pollSumUp(poll(
    { api_key: "k", config: { merchant_code: "M" } },
    {
      "sales/search": { items: [{ id: "2", closed_at: "2026-01-02T12:00:00Z" }, { id: "1", closed_at: "2026-01-02T09:00:00Z" }] },
      "sales/1": { items: [{ type: "CATALOG", quantity: 3, references: { sku: "A" } }, { type: "FEE", quantity: 1 }] },
      "sales/2": { items: [{ type: "CATALOG", quantity: 1, references: { sku: "B" }, price: { total_gross_amount: -199 } }] },
    },
  ));
  assertEquals(sales.map((x) => signed(x.canonical.lines)), [[["A", -3]], [["B", 1]]]);
});

Deno.test("Lightspeed R: one shop, new refresh token stored, voided sale undone", async () => {
  const saved: string[] = [];
  const sold = (saleID: string, extra: Any) => ({
    saleID, shopID: "1", completed: "true", completeTime: "2026-01-02T10:00:00+00:00", timeStamp: "2026-01-02T10:00:00+00:00",
    SaleLines: { SaleLine: { itemID: "9", unitQuantity: "2", Item: { customSku: "A" } } }, ...extra,
  });
  const { sales } = await pollLightspeedR(poll(
    { api_key: "old", api_secret: "x", config: { account_id: "5", shop_id: "1", client_id: "i" } },
    {
      "oauth/token": { access_token: "t", refresh_token: "new" },
      "Sale.json": { "@attributes": { next: "" }, Sale: [sold("1", {}), sold("2", { shopID: "2" }), sold("3", { voided: "true" })] },
    },
    saved,
  ));
  assertEquals(saved, ["new"]);
  assertEquals(sales.map((x) => POSTransactionReducer.computeTargetEffect(x.canonical)), [{ A: -2 }, {}]);
});

Deno.test("sales from before the connection are never fetched", () => {
  const config = { created_at: "2026-01-02T00:00:00Z" } as Any;
  const now = new Date("2026-01-05T00:00:00Z");
  assertEquals(pollWindow(config, now).toISOString(), "2026-01-02T00:00:00.000Z");
  assertEquals(pollWindow({ ...config, poll_cursor: "2026-01-01T00:00:00Z" }, now).toISOString(), "2026-01-02T00:00:00.000Z");
  assertEquals(pollWindow({ ...config, poll_cursor: "2026-01-04T00:00:00Z" }, now).toISOString(), "2026-01-04T00:00:00.000Z");
});
