import { assertEquals } from "jsr:@std/assert@^1";
import { AuthContext, canAccessStore, systemOrAdminOnly } from "./require-auth.ts";

const user = (role: string, extra: Partial<AuthContext> = {}): AuthContext =>
  ({ kind: "user", userId: "u", tenantId: "t", role, storeIds: ["A"], allStores: false, ...extra });
const service: AuthContext = { kind: "service", tenantId: "t" };

Deno.test("staff reach only their own stores", () => {
  for (const role of ["floor_staff", "warehouse_staff", "store_manager"]) {
    assertEquals([canAccessStore(user(role), "A"), canAccessStore(user(role), "B")], [true, false], role);
  }
  assertEquals(canAccessStore(user("buyer", { allStores: true }), "B"), true);
  assertEquals(canAccessStore(user("system_admin", { storeIds: [] }), "B"), true);
  assertEquals(canAccessStore(service, "B"), true);
});

Deno.test("scheduled jobs are for the system and administrators", () => {
  assertEquals(systemOrAdminOnly(service, {}), null);
  assertEquals(systemOrAdminOnly(user("tenant_admin"), {}), null);
  for (const role of ["floor_staff", "auditor", "store_manager", "buyer"]) {
    assertEquals(systemOrAdminOnly(user(role), {})?.status, 403, role);
  }
});
