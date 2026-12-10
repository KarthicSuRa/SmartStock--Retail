// /supabase/functions/projection-comparator/index.ts
// SmartStock LiveRetail V2 — Dual-Run Parity Comparator (Stage 2)
//
// Periodically audits live V1 ledger values against V2 event-projected positions
// to prove 99.99% convergence before retiring legacy calculation writes.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { requireServiceCaller, authFailureResponse } from "../_shared/security/require-auth.ts"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-tenant-id",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const auth = await requireServiceCaller(req)
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  try {
    const payload = await req.json().catch(() => ({}));
    const tenantId = payload.tenant_id;
    const locationId = payload.location_id ?? null;
    if (!tenantId) {
      return new Response(
        JSON.stringify({ error: "tenant_id is required" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
      );
    }

    // 1. Fetch V1 records
    const { data: v1Items } = await supabase
      .from("live_inventory_ledger")
      .select("store_id, sku, current_calculated_stock")
      .eq("tenant_id", tenantId);

    // 2. Fetch V2 records
    const { data: v2Items } = await supabase
      .from("inventory_position")
      .select("sku, location_id, sellable_qty")
      .eq("tenant_id", tenantId);

    // Compare per store × SKU; a SKU-only key would mix stores together.
    // V1's current_calculated_stock was sellable stock, so V2's sellable_qty is compared.
    const inScope = (loc: string) => !locationId || loc === locationId;
    const v1Map = new Map(
      (v1Items || []).filter((i) => inScope(i.store_id)).map((i) => [`${i.store_id}|${i.sku}`, Number(i.current_calculated_stock || 0)])
    );
    const v2Map = new Map(
      (v2Items || []).filter((i) => inScope(i.location_id)).map((i) => [`${i.location_id}|${i.sku}`, Number(i.sellable_qty || 0)])
    );

    const allKeys = new Set([...v1Map.keys(), ...v2Map.keys()]);
    let matchedCount = 0;
    let unexplainedCount = 0;

    const recordsToInsert = [];

    for (const key of allKeys) {
      const [storeId, sku] = key.split("|");
      const v1Qty = v1Map.has(key) ? v1Map.get(key)! : null;
      const v2Qty = v2Map.has(key) ? v2Map.get(key)! : null;

      let status = "MATCHED";
      let explanation: any = {};

      if (v1Qty === null) {
        status = "V1_MISSING";
      } else if (v2Qty === null) {
        status = "V2_MISSING";
      } else {
        const diff = v2Qty - v1Qty;
        if (diff === 0) {
          status = "MATCHED";
          matchedCount++;
        } else {
          // Check for explained offsets (e.g. pending scraps)
          status = "UNEXPLAINED";
          unexplainedCount++;
          explanation = { diff, reason: "Divergence between V1 static formula and V2 projected state" };
        }
      }

      recordsToInsert.push({
        tenant_id: tenantId,
        location_id: storeId,
        sku,
        v1_legacy_qty: v1Qty,
        v2_estimated_qty: v2Qty,
        agreement_status: status,
        explanation,
        sampled_at: new Date().toISOString(),
      });
    }

    if (recordsToInsert.length > 0) {
      await supabase.from("projection_comparison").insert(recordsToInsert);
    }

    const parityPct = allKeys.size > 0 ? ((matchedCount / allKeys.size) * 100).toFixed(2) : "100.00";

    return new Response(
      JSON.stringify({
        status: "success",
        total_skus_compared: allKeys.size,
        matched: matchedCount,
        unexplained: unexplainedCount,
        parity_percentage: `${parityPct}%`,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 }
    );
  } catch (err) {
    console.error("[projection-comparator] Error:", err);
    return new Response(
      JSON.stringify({ status: "error", message: (err as Error).message }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
    );
  }
});
