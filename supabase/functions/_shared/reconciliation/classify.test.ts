import { assertEquals } from "jsr:@std/assert@^1";
import { classifyVariance, normalizeMaterialNumber, severityFor } from "./classify.ts";

Deno.test("matched when quantities agree within tolerance", () => {
  const r = classifyVariance({ expectedQty: 10, sapQty: 10.0001 });
  assertEquals(r.status, "MATCHED");
  assertEquals(r.unexplainedVariance, 0);
  assertEquals(r.financialExposure, 0);
  assertEquals(r.severity, null);
});

Deno.test("SAP higher by an unposted scrap is explained", () => {
  // SmartStock recorded 4 damaged units; SAP has not received the scrap yet.
  const r = classifyVariance({ expectedQty: 46, sapQty: 50, pendingUnpostedDecrease: 4, unitPrice: 3 });
  assertEquals(r.status, "EXPLAINED_VARIANCE");
  assertEquals(r.totalVariance, 4);
  assertEquals(r.explainedVariance, 4);
  assertEquals(r.unexplainedVariance, 0);
});

Deno.test("only the part beyond pending scraps is unexplained", () => {
  const r = classifyVariance({ expectedQty: 40, sapQty: 50, pendingUnpostedDecrease: 4, unitPrice: 2.5 });
  assertEquals(r.status, "UNEXPLAINED_VARIANCE");
  assertEquals(r.explainedVariance, 4);
  assertEquals(r.unexplainedVariance, 6);
  assertEquals(r.financialExposure, 15);
  assertEquals(r.severity, "HIGH");
});

Deno.test("SAP lower than SmartStock is never explained by pending scraps", () => {
  const r = classifyVariance({ expectedQty: 18, sapQty: 14, pendingUnpostedDecrease: 2, unitPrice: null });
  assertEquals(r.status, "UNEXPLAINED_VARIANCE");
  assertEquals(r.explainedVariance, 0);
  assertEquals(r.unexplainedVariance, -4);
  // No price from SAP: exposure stays unknown rather than invented.
  assertEquals(r.financialExposure, null);
  assertEquals(r.severity, "MEDIUM");
});

Deno.test("SAP higher by net POS sales SAP has not received is explained", () => {
  // SmartStock applied 5 sales (net) that SAP's overnight POS posting has not booked yet.
  const r = classifyVariance({ expectedQty: 45, sapQty: 50, unpostedPosNet: 5, unitPrice: 4 });
  assertEquals(r.status, "EXPLAINED_VARIANCE");
  assertEquals(r.explainedVariance, 5);
  assertEquals(r.explainedParts, { scrap: 0, pos_net: 5 });
  assertEquals(r.unexplainedVariance, 0);
  assertEquals(r.financialExposure, 0);
});

Deno.test("SAP lower by net POS returns SAP has not received is explained", () => {
  const r = classifyVariance({ expectedQty: 13, sapQty: 10, unpostedPosNet: -3, unitPrice: 4 });
  assertEquals(r.status, "EXPLAINED_VARIANCE");
  assertEquals(r.totalVariance, -3);
  assertEquals(r.explainedVariance, -3);
  assertEquals(r.explainedParts, { scrap: 0, pos_net: -3 });
  assertEquals(r.unexplainedVariance, 0);
});

Deno.test("only the part beyond the unposted POS movement is unexplained", () => {
  const r = classifyVariance({ expectedQty: 18, sapQty: 14, unpostedPosNet: -1, unitPrice: 10 });
  assertEquals(r.status, "UNEXPLAINED_VARIANCE");
  assertEquals(r.explainedVariance, -1);
  assertEquals(r.unexplainedVariance, -3);
  assertEquals(r.financialExposure, 30);
});

Deno.test("POS timing explains a variance only in its own direction; scrap only a positive one", () => {
  const up = classifyVariance({ expectedQty: 10, sapQty: 14, unpostedPosNet: -9 });
  assertEquals(up.explainedVariance, 0);
  assertEquals(up.unexplainedVariance, 4);
  const down = classifyVariance({ expectedQty: 14, sapQty: 10, pendingUnpostedDecrease: 9, unpostedPosNet: 9 });
  assertEquals(down.explainedVariance, 0);
  assertEquals(down.unexplainedVariance, -4);
});

Deno.test("scrap is used first, then POS timing", () => {
  const r = classifyVariance({ expectedQty: 40, sapQty: 50, pendingUnpostedDecrease: 4, unpostedPosNet: 5, unitPrice: 2 });
  assertEquals(r.explainedParts, { scrap: 4, pos_net: 5 });
  assertEquals(r.explainedVariance, 9);
  assertEquals(r.unexplainedVariance, 1);
  assertEquals(r.status, "UNEXPLAINED_VARIANCE");
  const full = classifyVariance({ expectedQty: 40, sapQty: 50, pendingUnpostedDecrease: 4, unpostedPosNet: 6 });
  assertEquals(full.status, "EXPLAINED_VARIANCE");
});

Deno.test("severity escalates on exposure", () => {
  assertEquals(severityFor(1, 1200), "CRITICAL");
  assertEquals(severityFor(2, 300), "HIGH");
  assertEquals(severityFor(1, 10), "LOW");
});

Deno.test("material numbers lose SAP zero padding", () => {
  assertEquals(normalizeMaterialNumber("000000000010000001"), "10000001");
  assertEquals(normalizeMaterialNumber("MAT-00918"), "MAT-00918");
  assertEquals(normalizeMaterialNumber("0"), "0");
});
