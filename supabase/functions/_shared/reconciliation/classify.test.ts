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
