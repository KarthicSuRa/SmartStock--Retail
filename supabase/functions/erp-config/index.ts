// Supabase Edge Function: erp-config
// Admin-only read/write endpoint for tenant SAP connection settings.
//
// Security guarantees:
//   * Requires an authenticated integration/system/tenant admin JWT.
//   * Client secrets are write-only: GET responses never return `client_secret`.
//   * Supports either an Edge secret reference (`client_secret_env`) or an
//     inline write-only `client_secret` stored in `erp_configurations.auth_config`.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  authFailureResponse,
  requireAdmin,
  requireAuth,
  resolveTenantScope,
} from "../_shared/security/require-auth.ts";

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
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    erp_name: row.erp_name,
    erp_type: row.erp_type,
    base_url: row.base_url,
    auth_method: row.auth_method,
    connection_status: row.connection_status,
    company_code: row.company_code ?? "",
    purchasing_org: row.purchasing_org ?? "",
    purchasing_group: row.purchasing_group ?? "",
    system_time_zone: sapDefaults.systemTimeZone ?? "",
    auth_config: {
      token_url: auth.token_url ?? "",
      cloud_connector_url: auth.cloud_connector_url ?? "",
      client_id: auth.client_id ?? "",
      scope: auth.scope ?? "",
      client_secret_env: auth.client_secret_env ?? "",
      has_inline_secret: Boolean(auth.client_secret),
    },
    last_health_check_at: row.last_health_check_at ?? null,
    last_sync_at: row.last_sync_at ?? null,
    last_error_message: row.last_error_message ?? null,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const auth = await requireAuth(req, { allowService: false });
  if (!auth.ok) return authFailureResponse(auth, corsHeaders);

  const scope = resolveTenantScope(req, auth.ctx);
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

  const erpName = String(body.erp_name ?? "").trim() || "SAP S/4HANA Production";
  const erpType = String(body.erp_type ?? "sap_s4hana").trim();
  const baseUrl = String(body.base_url ?? "").trim().replace(/\/+$/, "");
  const connectionStatus = String(body.connection_status ?? "active").trim();
  const tokenUrl = String(body.token_url ?? "").trim();
  const cloudConnectorUrl = String(body.cloud_connector_url ?? "").trim().replace(/\/+$/, "");
  const clientId = String(body.client_id ?? "").trim();
  const scopeVal = String(body.scope ?? "").trim();
  const secretMode = body.secret_mode === "inline" ? "inline" : "env";
  const clientSecretEnv = String(body.client_secret_env ?? "").trim();
  const clientSecret = typeof body.client_secret === "string" ? body.client_secret.trim() : "";
  const companyCode = String(body.company_code ?? "").trim() || null;
  const purchasingOrg = String(body.purchasing_org ?? "").trim() || null;
  const purchasingGroup = String(body.purchasing_group ?? "").trim() || null;
  const systemTimeZone = String(body.system_time_zone ?? "").trim();

  if (erpType !== "sap_s4hana" && erpType !== "sap_ecc") {
    return json({ error: "erp_type must be 'sap_s4hana' or 'sap_ecc'" }, 400);
  }
  if (!isHttpsUrl(baseUrl)) {
    return json({ error: "base_url must be a valid https:// URL" }, 400);
  }
  if (!tokenUrl && !cloudConnectorUrl) {
    return json({ error: "Provide either an OAuth token_url or a cloud_connector_url" }, 400);
  }
  if (tokenUrl && !isHttpsUrl(tokenUrl)) {
    return json({ error: "token_url must be a valid https:// URL" }, 400);
  }
  if (cloudConnectorUrl && !isHttpsUrl(cloudConnectorUrl)) {
    return json({ error: "cloud_connector_url must be a valid https:// URL" }, 400);
  }
  if (!clientId) {
    return json({ error: "client_id is required" }, 400);
  }
  if (connectionStatus !== "active" && connectionStatus !== "inactive") {
    return json({ error: "connection_status must be 'active' or 'inactive'" }, 400);
  }
  if (systemTimeZone && !isValidTimeZone(systemTimeZone)) {
    return json({ error: `'${systemTimeZone}' is not a valid IANA time zone (e.g. Europe/Amsterdam)` }, 400);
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

  const nextAuth: Record<string, unknown> = {
    client_id: clientId,
    ...(tokenUrl ? { token_url: tokenUrl } : {}),
    ...(cloudConnectorUrl ? { cloud_connector_url: cloudConnectorUrl } : {}),
    ...(scopeVal ? { scope: scopeVal } : {}),
  };

  if (secretMode === "env") {
    if (!clientSecretEnv) {
      return json({ error: "client_secret_env is required (e.g. SAP_CLIENT_SECRET)" }, 400);
    }
    if (!/^[A-Z0-9_]+$/.test(clientSecretEnv)) {
      return json({ error: "client_secret_env must contain only uppercase letters, digits, and underscores" }, 400);
    }
    nextAuth.client_secret_env = clientSecretEnv;
  } else {
    const resolvedSecret = clientSecret || String(existingAuth.client_secret ?? "");
    if (!resolvedSecret) {
      return json({ error: "client_secret is required when saving secret directly from the UI" }, 400);
    }
    nextAuth.client_secret = resolvedSecret;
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

  const payload = {
    tenant_id: tenantId,
    erp_name: erpName,
    erp_type: erpType,
    base_url: baseUrl,
    auth_method: "oauth2",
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
