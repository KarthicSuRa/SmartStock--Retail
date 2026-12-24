import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { canApprove, canReject } from "./rules.ts";

const c = (status: string, case_type = "INVENTORY_UNCERTAINTY") => ({ status, case_type });

Deno.test("only a waiting count can be decided", () => {
  assertEquals(canApprove(c("AWAITING_APPROVAL")), true);
  assertEquals(canReject(c("AWAITING_APPROVAL")), true);
  for (const status of ["OPEN", "ASSIGNED", "IN_PROGRESS", "REJECTED", "CANCELLED", "RESOLVED"]) {
    assertEquals(canApprove(c(status)), false, status);
    assertEquals(canReject(c(status)), false, status);
  }
});

Deno.test("an open SAP difference can be accepted, a closed one cannot", () => {
  assertEquals(canApprove(c("OPEN", "SAP_VARIANCE")), true);
  for (const status of ["REJECTED", "CANCELLED", "RESOLVED"]) {
    assertEquals(canApprove(c(status, "SAP_VARIANCE")), false, status);
  }
});

Deno.test("an unfinished approval can be completed but not rejected", () => {
  assertEquals(canApprove(c("APPROVED")), true);
  assertEquals(canReject(c("APPROVED")), false);
});
