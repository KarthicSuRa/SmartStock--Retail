// Supabase Edge Function: erp-config
// Admin-only read/write endpoint for tenant SAP connection settings.
//
// Security guarantees:
//   * Requires an authenticated integration/system/tenant admin JWT.
//   * Secrets are write-only: GET responses never return a secret value.
//   * Connection methods (auth_method): oauth2 (client credentials), basic
//     (technical user + password), api_key, x509 (client certificate). See
//     _shared/erp-adapter/auth.ts. Each secret is either an Edge secret
//     reference (`*_env`, recommended) or, for oauth2/basic/api_key, an inline
//     write-only value in erp_configurations.auth_config (not browser-readable).

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  authFailureResponse,
  requireAdmin,
  requireAuth,
  resolveTenantScope,
} from "../_shared/security/require-auth.ts";
import {
  ENV_NAME_PATTERN,
  SECRET_FIELDS,
  normalizeAuthMethod,
  redactAuthConfig,
  validateAuthShape,
  type SapAuthMethod,
} from "../_shared/erp-adapter/auth.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-tenant-id",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
    status,
  });
}

function isHttpsUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function sanitizeRow(row: Record<string, any> | null) {
  if (!row) return null;
  const auth = (row.auth_config ?? {}) as Record<string, any>;
  const meta = (row.metadata ?? {}) as Record<string, any>;
  const sapDefaults = (meta.sap_defaults ?? {}) as Record<string, any>;
  const method = normalizeAuthMethod(row.auth_method);
  const primary = SECRET_FIELDS[method][0];
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    erp_name: row.erp_name,
    erp_type: row.erp_type,
    base_url: row.base_url,
    auth_method: method,
    connection_status: row.connection_status,
    company_code: row.company_code ?? "",
    purchasing_org: row.purchasing_org ?? "",
    purchasing_group: row.purchasing_group ?? "",
    system_time_zone: sapDefaults.systemTimeZone ?? "",
    sap_client: auth.sap_client ?? meta.sap_client ?? "",
    auth_config: {
      ...redactAuthConfig(auth),
      // Name of the Edge secret holding this method's main secret, if any.
      secret_env: auth[primary.env] ?? "",
      has_inline_secret: Boolean(auth[primary.inline]),
    },
    last_health_check_at: row.last_health_check_at ?? null,
    last_sync_at: row.last_sync_at ?? null,
    last_error_message: row.last_error_message ?? null,
  };
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const auth = await requireAuth(req, { allowService: false });
  if (!auth.ok) return authFailureResponse(auth, corsHeaders);

  const scope = resolveTenantScope(auth.ctx, req.headers.get("x-tenant-id"));
  if (!scope.ok) return authFailureResponse(scope, corsHeaders);

  const admin = requireAdmin(auth.ctx);
  if (!admin.ok) return authFailureResponse(admin, corsHeaders);

  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!url || !serviceKey) {
    return json({ error: "Supabase service credentials unavailable" }, 500);
  }

  const db = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const tenantId = scope.tenantId;

  let body: Record<string, any> = {};
  if (req.method === "POST") {
    try {
      body = (await req.json()) ?? {};
    } catch {
      return json({ error: "Invalid JSON body" }, 400);
    }
  }

  const action = req.method === "GET" ? "get" : (body.action ?? "save");

  if (action === "get") {
    const { data, error } = await db
      .from("erp_configurations")
      .select("*")
      .eq("tenant_id", tenantId)
      .order("connection_status", { ascending: true })
      .order("created_at", { ascending: false })
      .limit(1);

    if (error) return json({ error: error.message }, 500);
    return json({ config: sanitizeRow(data?.[0] ?? null) });
  }

  if (action !== "save") {
    return json({ error: `Unsupported action '${action}'` }, 400);
  }

  const erpName = str(body.erp_name) || "SAP S/4HANA Production";
  const erpType = str(body.erp_type) || "sap_s4hana";
  const authMethod: SapAuthMethod = normalizeAuthMethod(body.auth_method);
  const baseUrl = str(body.base_url).replace(/\/+$/, "");
  const connectionStatus = str(body.connection_status) || "inactive";
  const companyCode = str(body.company_code) || null;
  const purchasingOrg = str(body.purchasing_org) || null;
  const purchasingGroup = str(body.purchasing_group) || null;
  const systemTimeZone = str(body.system_time_zone);

  // Method-independent settings.
  const tokenUrl = str(body.token_url);
  const cloudConnectorUrl = str(body.cloud_connector_url).replace(/\/+$/, "");
  const sapClientInput = body.sap_client === undefined ? undefined : str(body.sap_client);
  const caCertEnv = str(body.ca_cert_env);

  // The method's main secret: `secret_env` (an Edge secret NAME) or, with
  // secret_mode 'inline', `secret_value`. The pre-method field names
  // (client_secret_env / client_secret) are still accepted for oauth2.
  const secretMode = body.secret_mode === "inline" ? "inline" : "env";
  const secretEnv = str(body.secret_env) || (authMethod === "oauth2" ? str(body.client_secret_env) : "");
  const secretValue = typeof body.secret_value === "string"
    ? body.secret_value.trim()
    : authMethod === "oauth2" && typeof body.client_secret === "string" ? body.client_secret.trim() : "";

  if (erpType !== "sap_s4hana" && erpType !== "sap_ecc") {
    return json({ error: "erp_type must be 'sap_s4hana' or 'sap_ecc'" }, 400);
  }
  if (!isHttpsUrl(baseUrl)) {
    return json({ error: "base_url must be a valid https:// URL (SAP must be reachable over HTTPS from Supabase)" }, 400);
  }
  if (tokenUrl && !isHttpsUrl(tokenUrl)) {
    return json({ error: "token_url must be a valid https:// URL" }, 400);
  }
  if (cloudConnectorUrl && !isHttpsUrl(cloudConnectorUrl)) {
    return json({ error: "cloud_connector_url must be a valid https:// URL" }, 400);
  }
  if (connectionStatus !== "active" && connectionStatus !== "inactive") {
    return json({ error: "connection_status must be 'active' or 'inactive'" }, 400);
  }
  if (systemTimeZone && !isValidTimeZone(systemTimeZone)) {
    return json({ error: `'${systemTimeZone}' is not a valid IANA time zone (e.g. Europe/Amsterdam)` }, 400);
  }
  if (sapClientInput && !/^\d{3}$/.test(sapClientInput)) {
    return json({ error: "sap_client must be the three-digit SAP client (MANDT), e.g. 100" }, 400);
  }
  for (const [field, value] of [
    ["secret_env", secretEnv], ["ca_cert_env", caCertEnv],
    ["client_cert_env", str(body.client_cert_env)], ["client_key_env", str(body.client_key_env)],
  ] as const) {
    if (value && !ENV_NAME_PATTERN.test(value)) {
      return json({ error: `${field} must be an Edge secret name: uppercase letters, digits and underscores` }, 400);
    }
  }

  // Load existing row (if any) so we can preserve metadata and existing inline secret if unchanged.
  const { data: existingRows, error: fetchErr } = await db
    .from("erp_configurations")
    .select("*")
    .eq("tenant_id", tenantId)
    .order("connection_status", { ascending: true })
    .order("created_at", { ascending: false })
    .limit(1);

  if (fetchErr) return json({ error: fetchErr.message }, 500);
  const existing = existingRows?.[0] ?? null;
  const existingAuth = (existing?.auth_config ?? {}) as Record<string, any>;
  const existingMeta = (existing?.metadata ?? {}) as Record<string, any>;
  const sameMethod = normalizeAuthMethod(existing?.auth_method) === authMethod;

  // auth_config is rebuilt for the chosen method, so a previous method's
  // settings and any secret no longer in use are not left behind.
  const nextAuth: Record<string, unknown> = {};
  const sapClient = sapClientInput ?? str(existingAuth.sap_client ?? existingMeta.sap_client);
  if (sapClient) nextAuth.sap_client = sapClient;
  if (caCertEnv) nextAuth.ca_cert_env = caCertEnv;

  switch (authMethod) {
    case "oauth2": {
      nextAuth.client_id = str(body.client_id);
      if (tokenUrl) nextAuth.token_url = tokenUrl;
      if (cloudConnectorUrl) nextAuth.cloud_connector_url = cloudConnectorUrl;
      if (str(body.scope)) nextAuth.scope = str(body.scope);
      if (body.token_auth_style === "body") nextAuth.token_auth_style = "body";
      break;
    }
    case "basic":
      nextAuth.username = str(body.username);
      break;
    case "api_key":
      if (str(body.api_key_header)) nextAuth.api_key_header = str(body.api_key_header);
      break;
    case "x509":
      nextAuth.client_cert_env = str(body.client_cert_env);
      nextAuth.client_key_env = str(body.client_key_env);
      if (!nextAuth.client_cert_env || !nextAuth.client_key_env) {
        return json({ error: "X.509 needs client_cert_env and client_key_env (Edge secrets holding the PEM certificate and private key)" }, 400);
      }
      break;
  }

  const shapeProblem = validateAuthShape(authMethod, nextAuth);
  if (shapeProblem) return json({ error: shapeProblem }, 400);

  if (authMethod !== "x509") {
    const field = SECRET_FIELDS[authMethod][0];
    if (secretMode === "env") {
      if (!secretEnv) {
        return json({ error: `${field.env} is required: the name of the Edge secret holding the ${field.label}` }, 400);
      }
      nextAuth[field.env] = secretEnv;
    } else {
      const kept = sameMethod ? str(existingAuth[field.inline]) : "";
      const resolved = secretValue || kept;
      if (!resolved) {
        return json({ error: `The ${field.label} is required when saving it directly from the UI` }, 400);
      }
      nextAuth[field.inline] = resolved;
    }
  }

  const nextSapDefaults = {
    ...((existingMeta.sap_defaults ?? {}) as Record<string, unknown>),
  };
  if (systemTimeZone) {
    nextSapDefaults.systemTimeZone = systemTimeZone;
  } else {
    delete nextSapDefaults.systemTimeZone;
  }

  const nextMeta: Record<string, unknown> = {
    ...existingMeta,
    sap_defaults: nextSapDefaults,
  };

  // The SAP client now lives in auth_config; drop the older metadata copy so a
  // cleared value cannot silently come back through the adapter's fallback.
  if (sapClientInput !== undefined) delete nextMeta.sap_client;

  const payload = {
    tenant_id: tenantId,
    erp_name: erpName,
    erp_type: erpType,
    base_url: baseUrl,
    auth_method: authMethod,
    auth_config: nextAuth,
    connection_status: connectionStatus,
    company_code: companyCode,
    purchasing_org: purchasingOrg,
    purchasing_group: purchasingGroup,
    metadata: nextMeta,
    updated_at: new Date().toISOString(),
  };

  let savedRow: Record<string, any> | null = null;
  if (existing?.id) {
    const { data, error } = await db
      .from("erp_configurations")
      .update(payload)
      .eq("id", existing.id)
      .eq("tenant_id", tenantId)
      .select("*")
      .single();
    if (error) return json({ error: error.message }, 500);
    savedRow = data;
  } else {
    const { data, error } = await db
      .from("erp_configurations")
      .insert(payload)
      .select("*")
      .single();
    if (error) return json({ error: error.message }, 500);
    savedRow = data;
  }

  return json({ config: sanitizeRow(savedRow) });
});
