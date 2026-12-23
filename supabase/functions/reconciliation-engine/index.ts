// /supabase/functions/reconciliation-engine/index.ts
// SmartStock LiveRetail V2 — Checkpoint Reconciliation Engine
//
// Reconciles one material at one location against a single SAP checkpoint
// quantity supplied by the caller (for example a projection worker that has
// just received an SAP_CHECKPOINT event). For a store-wide comparison that
// reads SAP directly, use erp-reconciliation.
//
// 1. Compares SmartStock's estimated on-hand with the SAP quantity.
// 2. Explains the part of the variance covered by unposted scraps.
// 3. Persists an inventory_reconciliations record.
// 4. Opens (or updates) a SAP_VARIANCE case for any unexplained variance.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { canAccessStore, STORE_REFUSAL, requireAuth, resolveTenantScope, authFailureResponse, isAdmin } from "../_shared/security/require-auth.ts";
import { persistReconciliations } from "../_shared/reconciliation/persist.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-tenant-id",
};

const RECONCILE_ROLES = new Set(["store_manager", "district_manager", "regional_manager"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { headers: { ...corsHeaders, "Content-Type": "application/json" }, status });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  // Writes reconciliation records and raises cases: never anonymous.
  const auth = await requireAuth(req, { allowService: true });
  if (!auth.ok) return authFailureResponse(auth, corsHeaders);

  const payload = await req.json().catch(() => ({}));
  // A body tenant_id is honoured for service callers only; for users it must
  // match their verified tenant or the request is refused.
  const scope = resolveTenantScope(auth.ctx, payload.tenant_id ?? req.headers.get("x-tenant-id"));
  if (!scope.ok) return authFailureResponse(scope, corsHeaders);
  const tenantId = scope.tenantId;

  if (auth.ctx.kind !== "service" && !isAdmin(auth.ctx) && !(auth.ctx.role && RECONCILE_ROLES.has(auth.ctx.role))) {
    return json({ error: "Forbidden: a manager or admin role is required to run reconciliation" }, 403);
  }

  const { location_id, material_id, sap_qty } = payload;
  if (!tenantId || !UUID_RE.test(tenantId) || !UUID_RE.test(String(location_id ?? "")) ||
      !UUID_RE.test(String(material_id ?? "")) || sap_qty == null || !Number.isFinite(Number(sap_qty))) {
    return json({ error: "tenant_id, location_id and material_id (UUIDs) and a numeric sap_qty are required" }, 400);
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  try {
    // The location must belong to the tenant.
    const { data: store, error: storeErr } = await supabase
      .from("stores")
      .select("id, sap_plant_code")
      .eq("id", location_id)
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (storeErr) throw storeErr;
    if (!store) return json({ error: "location_id is not a store of this tenant" }, 404);
    if (!canAccessStore(auth.ctx, store.id)) return json({ error: STORE_REFUSAL }, 403);

    const [{ data: position, error: posErr }, { data: material, error: matErr }] = await Promise.all([
      supabase
        .from("inventory_position")
        .select("sku, product_name, estimated_on_hand")
        .eq("tenant_id", tenantId)
        .eq("location_id", location_id)
        .eq("material_id", material_id)
        .maybeSingle(),
      supabase
        .from("material_master")
        .select("sku, description, standard_price")
        .eq("tenant_id", tenantId)
        .eq("id", material_id)
        .maybeSingle(),
    ]);
    if (posErr) throw posErr;
    if (matErr) throw matErr;
    if (!position && !material) return json({ error: "material_id is not known for this tenant" }, 404);

    const summary = await persistReconciliations(supabase, {
      tenantId,
      locationId: location_id,
      plantCode: store.sap_plant_code ?? null,
      source: "reconciliation-engine",
      lines: [{
        materialId: material_id,
        sku: position?.sku ?? material?.sku,
        productName: position?.product_name ?? material?.description ?? null,
        // No position yet means SmartStock expects nothing at this location.
        expectedQty: Number(position?.estimated_on_hand ?? 0),
        sapQty: Number(sap_qty),
        unitPrice: material?.standard_price != null ? Number(material.standard_price) : null,
      }],
    });

    return json({ status: "success", reconciliation: summary.lines[0], summary: { ...summary, lines: undefined } });
  } catch (err) {
    console.error("[reconciliation-engine] Error:", err);
    return json({ status: "error", message: (err as Error).message }, 500);
  }
});
