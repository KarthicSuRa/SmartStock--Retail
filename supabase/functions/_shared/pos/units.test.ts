import { assertEquals } from "jsr:@std/assert@^1";
import { POSUOMConverter } from "./uom-converter.ts";
import { squareUom } from "./connectors/square/square-mapper.ts";
import { CloverPOSConnector } from "./connectors/clover/clover-connector.ts";

Deno.test("Square measured quantities keep their unit", () => {
  assertEquals(squareUom({ quantity: "0.5", quantity_unit: { measurement_unit: { weight_unit: "IMPERIAL_POUND" } } }), "LB");
  assertEquals(squareUom({ quantity: "2" }), "EA");
});

Deno.test("weights convert, and a case without a pack size is not guessed", async () => {
  const lb = await POSUOMConverter.convert(null, "t", "A", 2, "lb");
  assertEquals([lb.base_uom, Number(lb.base_quantity.toFixed(5))], ["KG", 0.90718]);
  assertEquals((await POSUOMConverter.convert(null, "t", "A", 1, "CASE")).needs_rule, true);
});

Deno.test("Clover unitQty is in thousandths; other items are one per line", async () => {
  const tx = await CloverPOSConnector.getMapper().toCanonicalTransaction(
    {
      source_event_id: "o1",
      received_at: "2026-06-01T00:00:00Z",
      payload: { lineItems: { elements: [{ id: "a", unitQty: 1500, unitName: "kg" }, { id: "b" }] } },
    } as never,
    { tenant_id: "t", store_id: "s" } as never,
  );
  assertEquals(tx.lines.map((l) => [l.quantity, l.source_uom]), [[1.5, "KG"], [1, "EA"]]);
});
