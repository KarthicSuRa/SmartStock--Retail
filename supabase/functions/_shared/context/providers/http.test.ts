// Tests for the provider HTTP helper's bounded retry behaviour.
// Run: npx -y deno test --no-lock --node-modules-dir=auto supabase/functions/_shared/context/providers/http.test.ts

import { assertEquals, assertRejects } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { fetchJson } from "./http.ts";

function withFetch<T>(stub: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

Deno.test("retries a transient 503 then succeeds", async () => {
  let calls = 0;
  const stub = (async () => {
    calls++;
    if (calls < 3) return new Response("unavailable", { status: 503 });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const data = await withFetch(stub, () =>
    fetchJson<{ ok: boolean }>("https://example.test/x", { retries: 2, retryBaseMs: 1 })
  );
  assertEquals(data.ok, true);
  assertEquals(calls, 3);
});

Deno.test("does not retry a permanent 404", async () => {
  let calls = 0;
  const stub = (async () => {
    calls++;
    return new Response("missing", { status: 404 });
  }) as typeof fetch;

  await withFetch(stub, async () => {
    await assertRejects(
      () => fetchJson("https://example.test/x", { retries: 3, retryBaseMs: 1 }),
      Error,
      "HTTP 404",
    );
  });
  assertEquals(calls, 1);
});

Deno.test("retries a transient network error", async () => {
  let calls = 0;
  const stub = (async () => {
    calls++;
    if (calls === 1) throw new TypeError("network down");
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const data = await withFetch(stub, () =>
    fetchJson<{ ok: boolean }>("https://example.test/x", { retries: 1, retryBaseMs: 1 })
  );
  assertEquals(data.ok, true);
  assertEquals(calls, 2);
});
