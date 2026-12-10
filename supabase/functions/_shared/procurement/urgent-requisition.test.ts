import { assertEquals } from "jsr:@std/assert@^1";
import { resolvePurchasingMode, sendUrgentRequisition } from "./urgent-requisition.ts";
import { OutcomeUnknownError, SapWriteNotAllowedError } from "../erp-adapter/errors.ts";

// deno-lint-ignore no-explicit-any
const dbReturning = (result: any) => ({
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => result }) }) }),
});

Deno.test("purchasing mode: missing row, error or unknown value means RECOMMEND", async () => {
  assertEquals(await resolvePurchasingMode(dbReturning({ data: null, error: null }), "t"), "RECOMMEND");
  assertEquals(await resolvePurchasingMode(dbReturning({ data: null, error: { message: "relation does not exist" } }), "t"), "RECOMMEND");
  assertEquals(await resolvePurchasingMode(dbReturning({ data: { mode: "other" }, error: null }), "t"), "RECOMMEND");
  assertEquals(await resolvePurchasingMode(dbReturning({ data: { mode: "SAP_REQUISITIONS" }, error: null }), "t"), "SAP_REQUISITIONS");
});

const ITEM = { stagedPrId: "pr-1", material: "M1", plant: "1001", quantity: 6, uom: "EA", createdBy: "u1" };

Deno.test("urgent send: only a number returned by SAP counts as sent", async () => {
  // deno-lint-ignore no-explicit-any
  let seen: any;
  const ok = await sendUrgentRequisition({
    postPurchaseRequisition: async (pr) => { seen = pr; return { success: true, erp_pr_number: "10000042" }; },
  }, ITEM);
  assertEquals(ok, { outcome: "sent", erp_pr_number: "10000042" });
  assertEquals(seen.items.length, 1);
  assertEquals(seen.priority, "CRITICAL");
  assertEquals(seen.items[0].plant, "1001");

  const noNumber = await sendUrgentRequisition({ postPurchaseRequisition: async () => ({ success: true }) }, ITEM);
  assertEquals(noNumber.outcome, "rejected");
  const failed = await sendUrgentRequisition({ postPurchaseRequisition: async () => ({ success: false, errors: ["bad plant"] }) }, ITEM);
  assertEquals(failed, { outcome: "rejected", error: "bad plant" });
});

Deno.test("urgent send: outcome-unknown and refused writes are classified, other errors propagate", async () => {
  const unknown = await sendUrgentRequisition({
    postPurchaseRequisition: async () => { throw new OutcomeUnknownError("no response"); },
  }, ITEM);
  assertEquals(unknown, { outcome: "unknown", error: "no response" });

  const refused = await sendUrgentRequisition({
    postPurchaseRequisition: async () => { throw new SapWriteNotAllowedError("PURCHASE_REQUISITION", "refused"); },
  }, ITEM);
  assertEquals(refused, { outcome: "rejected", error: "refused" });

  let threw = false;
  try {
    await sendUrgentRequisition({ postPurchaseRequisition: async () => { throw new Error("boom"); } }, ITEM);
  } catch { threw = true; }
  assertEquals(threw, true);
});
