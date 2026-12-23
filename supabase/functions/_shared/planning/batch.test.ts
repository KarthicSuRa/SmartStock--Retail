import { assertEquals } from "jsr:@std/assert@^1";
import { runPlanningBatch } from "./batch.ts";

function fakeDb(count: number) {
  const saved: Record<string, unknown>[] = [];
  const items = Array.from({ length: count }, (_, i) => ({ store_id: "s", material_id: `m${i}` }));
  let claimArgs: Record<string, unknown> = {};
  return {
    saved,
    args: () => claimArgs,
    rpc: (_: string, args: Record<string, unknown>) => {
      claimArgs = args;
      return Promise.resolve({ data: items, error: null });
    },
    from: () => ({
      update: (values: Record<string, unknown>) => {
        saved.push(values);
        const chain: { eq: () => typeof chain; error: null } = { eq: () => chain, error: null };
        return chain;
      },
    }),
  };
}

Deno.test("a failing item is recorded and the others still run", async () => {
  const db = fakeDb(3);
  const summary = await runPlanningBatch(db, { tenantId: "t", job: "forecast", limit: 500 }, (item) =>
    item.material_id === "m1" ? Promise.reject(new Error("boom")) : Promise.resolve());
  assertEquals([summary.done, summary.failed, summary.released], [2, 1, 0]);
  assertEquals(db.saved[1].last_error, "boom");
  assertEquals(db.args().p_limit, 100);
});

Deno.test("items not started within the time budget are handed back", async () => {
  const db = fakeDb(3);
  const summary = await runPlanningBatch(db, { tenantId: "t", job: "reorder", limit: 3, budgetMs: 5 }, () =>
    new Promise((resolve) => setTimeout(resolve, 20)));
  assertEquals([summary.done, summary.released], [1, 2]);
  assertEquals(db.saved[2].run_day, null);
});
