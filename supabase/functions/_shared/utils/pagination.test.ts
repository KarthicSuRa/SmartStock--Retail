// Tests for the shared paginated query helper.
// Run: npx -y deno test --no-lock --node-modules-dir=auto supabase/functions/_shared/utils/pagination.test.ts

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { fetchPagedRows } from "./pagination.ts";

function pageFactory(total: number, seen?: Array<[number, number]>) {
  return (from: number, to: number) => {
    seen?.push([from, to]);
    const data = [];
    for (let i = from; i <= Math.min(to, total - 1); i++) data.push({ i });
    return Promise.resolve({ data, error: null });
  };
}

Deno.test("collects every row across pages without truncating", async () => {
  const seen: Array<[number, number]> = [];
  const result = await fetchPagedRows(pageFactory(2500, seen), 1000, 10);
  assertEquals(result.rows.length, 2500);
  assertEquals(result.truncated, false);
  assertEquals(result.pages, 3);
  assertEquals(seen[0], [0, 999]);
  assertEquals(seen[2], [2000, 2999]);
});

Deno.test("reports truncation when maxPages is reached", async () => {
  const result = await fetchPagedRows(pageFactory(5000), 1000, 2);
  assertEquals(result.rows.length, 2000);
  assertEquals(result.truncated, true);
  assertEquals(result.pages, 2);
});

Deno.test("throws the query error instead of returning a partial slice", async () => {
  let failed = false;
  try {
    await fetchPagedRows(() => Promise.resolve({ data: null, error: new Error("boom") }));
  } catch (error) {
    failed = (error as Error).message === "boom";
  }
  assertEquals(failed, true);
});

Deno.test("an exactly-full final page still stops without a phantom page", async () => {
  const result = await fetchPagedRows(pageFactory(2000), 1000, 5);
  assertEquals(result.rows.length, 2000);
  assertEquals(result.pages, 3);
});
