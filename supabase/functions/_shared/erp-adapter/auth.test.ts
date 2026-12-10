import { assert, assertEquals, assertThrows } from "jsr:@std/assert@^1";
import {
  SapRequestAuth, redactAuthConfig, resolveAuthSecrets, secretStatus, validateAuthShape,
} from "./auth.ts";
import { SapConfigurationError } from "./errors.ts";
import { SAPAdapter } from "./sap-adapter.ts";
import { AdapterFactory } from "./factory.ts";

const env = (vars: Record<string, string>) => (name: string) => vars[name];

Deno.test("basic: Authorization header from user and Edge-secret password", () => {
  const auth = new SapRequestAuth("basic", { username: "SMARTSTOCK_INT", password_env: "SAP_PASSWORD" }, env({ SAP_PASSWORD: "pä55" }));
  const header = auth.staticHeaders().Authorization;
  assert(header.startsWith("Basic "));
  const decoded = new TextDecoder().decode(Uint8Array.from(atob(header.slice(6)), (c) => c.charCodeAt(0)));
  assertEquals(decoded, "SMARTSTOCK_INT:pä55");
});

Deno.test("api_key: default APIKey header, custom header honoured", () => {
  assertEquals(new SapRequestAuth("api_key", { api_key: "k1" }).staticHeaders(), { APIKey: "k1" });
  assertEquals(
    new SapRequestAuth("api_key", { api_key_env: "K", api_key_header: "x-api-key" }, env({ K: "k2" })).staticHeaders(),
    { "x-api-key": "k2" },
  );
});

Deno.test("resolveAuthSecrets: names the missing Edge secret", () => {
  const err = assertThrows(
    () => resolveAuthSecrets("basic", { username: "U", password_env: "SAP_PASSWORD" }, env({})),
    SapConfigurationError,
  );
  assert(err.message.includes("SAP_PASSWORD"));
});

Deno.test("resolveAuthSecrets: resolves env into inline keys", () => {
  const resolved = resolveAuthSecrets(
    "oauth2",
    { client_id: "C", token_url: "https://t/oauth/token", client_secret_env: "S" },
    env({ S: "secret" }),
  );
  assertEquals(resolved.client_secret, "secret");
});

Deno.test("resolveAuthSecrets: private keys are Edge-secret only", () => {
  assertThrows(
    () => resolveAuthSecrets("x509", { client_cert_pem: "CERT", client_key_pem: "KEY" }, env({})),
    SapConfigurationError,
    "Edge secret",
  );
});

Deno.test("validateAuthShape: required non-secret settings per method", () => {
  assert(validateAuthShape("oauth2", { client_id: "C" })?.includes("token_url"));
  assert(validateAuthShape("basic", {})?.includes("username"));
  assertEquals(validateAuthShape("basic", { username: "U" }), null);
  assert(validateAuthShape("api_key", { api_key_header: "bad header" }));
});

Deno.test("secretStatus and redactAuthConfig never expose values", () => {
  const auth = { username: "U", password: "p", ca_cert_env: "CA", api_key: "k", client_secret: "s" };
  const status = secretStatus("basic", auth, env({}));
  assertEquals(status.find((s) => s.field === "password")?.source, "inline");
  assertEquals(status.find((s) => s.field === "ca_cert_pem")?.present, false);
  assert(!JSON.stringify(status).includes('"p"'));
  assertEquals(redactAuthConfig(auth), { username: "U", ca_cert_env: "CA" });
});

Deno.test("x509: missing certificate is a configuration error, not a plain fetch", () => {
  assertThrows(() => new SapRequestAuth("x509", {}).httpClient(), SapConfigurationError);
});

Deno.test("factory: basic connection builds without any OAuth settings", () => {
  Deno.env.set("TEST_SAP_PASSWORD", "pw");
  try {
    const adapter = AdapterFactory.createAdapter({
      id: "00000000-0000-0000-0000-000000000001", tenant_id: "t", erp_type: "sap_s4hana",
      base_url: "https://sap.example.test", auth_method: "basic",
      auth_config: { username: "U", password_env: "TEST_SAP_PASSWORD" } as any,
      connection_status: "inactive", created_at: "", updated_at: "",
    });
    assert(adapter instanceof SAPAdapter);
    assertEquals((adapter as SAPAdapter).authMethod, "basic");
  } finally {
    Deno.env.delete("TEST_SAP_PASSWORD");
  }
});

Deno.test("adapter: basic auth on reads and on the CSRF fetch, no token request", async () => {
  const seen: Array<{ url: string; auth?: string; csrf?: string }> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    seen.push({ url: String(input), auth: h.Authorization, csrf: h["X-CSRF-Token"] });
    if (h["X-CSRF-Token"] === "Fetch") return new Response("", { status: 200, headers: { "x-csrf-token": "tok" } });
    return new Response(JSON.stringify({ d: { results: [] } }), { status: 200 });
  }) as typeof fetch;
  try {
    const adapter = new SAPAdapter({
      base_url: "https://sap.example.test", auth_method: "basic",
      auth_config: { username: "U", password: "p", sap_client: "100" },
    } as any);
    const health = await adapter.healthCheck();
    assertEquals(health.status, "healthy");
    const res = await adapter.rawGet("/sap/opu/odata/sap/API_PRODUCT_SRV/", { headers: { "X-CSRF-Token": "Fetch" } });
    assertEquals(res.headers.get("x-csrf-token"), "tok");
    assert(seen.every((c) => c.auth === `Basic ${btoa("U:p")}`), "every call carries Basic auth");
    assert(seen.every((c) => c.url.includes("sap-client=100")));
    assert(!seen.some((c) => c.url.includes("oauth")), "no OAuth token request");
  } finally {
    globalThis.fetch = realFetch;
  }
});

Deno.test("adapter: OAuth token request can carry credentials in the body", async () => {
  let tokenBody = "";
  let tokenAuth: string | undefined;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/oauth/token")) {
      tokenBody = String(init?.body);
      tokenAuth = (init?.headers as Record<string, string>).Authorization;
      return new Response(JSON.stringify({ access_token: "T", expires_in: 3600 }), { status: 200 });
    }
    assertEquals((init?.headers as Record<string, string>).Authorization, "Bearer T");
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    const adapter = new SAPAdapter({
      base_url: "https://sap.example.test", auth_method: "oauth2",
      auth_config: { client_id: "C", client_secret: "S", token_url: "https://idp.example.test/oauth/token", token_auth_style: "body" },
    } as any);
    assertEquals((await adapter.healthCheck()).status, "healthy");
    assert(tokenBody.includes("client_id=C") && tokenBody.includes("client_secret=S"));
    assertEquals(tokenAuth, undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});
