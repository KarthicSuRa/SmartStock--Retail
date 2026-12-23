import { assertEquals } from "jsr:@std/assert@^1";
import { GenericPOSMapper } from "./generic-mapper.ts";
import { POSTransactionReducer } from "../../transaction-reducer.ts";

const effect = async (payload: Record<string, unknown>) => {
  const txn = await new GenericPOSMapper().toCanonicalTransaction(
    { payload, source_event_id: "T1", source_system: "POS", received_at: "2026-01-01T10:00:00Z" } as never,
    { tenant_id: "t", store_id: "s" } as never,
  );
  return POSTransactionReducer.computeTargetEffect(txn);
};

Deno.test("a return receipt with positive quantities adds stock back", async () => {
  const items = [{ sku: "A", quantity: 2 }];
  assertEquals(await effect({ items }), { A: -2 });
  assertEquals(await effect({ type: "RETURN", items }), { A: 2 });
  assertEquals(await effect({ items: [{ sku: "A", quantity: -2 }] }), { A: 2 });
});
