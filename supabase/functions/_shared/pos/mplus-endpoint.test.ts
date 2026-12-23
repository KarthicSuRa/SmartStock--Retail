import { assertEquals } from "jsr:@std/assert@^1";
import { handlePosIngestion } from "./ingest.ts";
import { mplusSignature } from "./webhook-security.ts";

const ID = "11111111-1111-4111-8111-111111111111";
const SECRET = "eFc5HrxwLbONJ+EYXrbHB+a9HueYIQzotgKRLRVAfx0=";
const config = { id: ID, tenant_id: "t", store_id: ID, pos_type: "mplus", webhook_secret: SECRET, config: {} };
// deno-lint-ignore no-explicit-any
const db = { from: () => ({
  select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: config }) }) }),
  update: () => ({ eq: () => Promise.resolve({ error: null }) }),
}) } as any;

const call = async (path: string, body: string, signature: string) =>
  handlePosIngestion(
    new Request(`https://x.test/pos-webhook/${path}`, { method: "POST", body, headers: { "x-mplus-signature": signature } }),
    db,
  );

Deno.test("Mplus: other events are acknowledged with a signed reply, bad signatures refused", async () => {
  const body = "{}";
  const ok = await call(`${ID}/startSession`, body, await mplusSignature(body, SECRET));
  assertEquals(ok.status, 200);
  assertEquals(ok.headers.get("x-mplus-signature"), await mplusSignature("", SECRET));
  assertEquals((await call(`${ID}/completeSession`, body, "wrong")).status, 401);
});
