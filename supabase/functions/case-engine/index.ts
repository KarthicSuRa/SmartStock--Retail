// /supabase/functions/case-engine/index.ts
// SmartStock LiveRetail V2 — Operational Case / Exception Engine
//
// Turns live stock risk into operational cases with a measured financial
// exposure and an owner:
//   * STOCKOUT_RISK from v_inventory_planning (live position, latest velocity,
//     configured thresholds and lead time).
//   * EXPIRY_RISK from inventory_batches, using FEFO demand at current velocity.
// Figures come from _shared/cases/rules.ts; missing inputs give null, never a
// placeholder. One active case per store × material × type: later runs update
// it, and an OPEN, unassigned case whose risk has gone is resolved.
//
// Body: { tenant_id?: uuid, location_id?: uuid }. Without tenant_id every
// tenant is evaluated (cron); service callers only.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { requireServiceCaller, authFailureResponse } from "../_shared/security/require-auth.ts";
import {
  ACTIVE_CASE_STATUSES,
  BatchRow,
  CaseDraft,
  evaluateExpiry,
  evaluateStockout,
  PlanningRow,
} from "../_shared/cases/rules.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-tenant-id",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXPIRY_HORIZON_DAYS = 5;
const PAGE = 1000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, "Content-Type": "application/json" },
    status,
  });
}

// deno-lint-ignore no-explicit-any
async function fetchAll(build: (from: number, to: number) => any): Promise<any[]> {
  const rows: any[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

interface Summary {
  tenant_id: string;
  created: number;
  updated: number;
  resolved: number;
  stockout_risks: number;
  expiry_risks: number;
}

async function evaluateTenant(supabase: SupabaseClient, tenantId: string, locationId: string | null): Promise<Summary> {
  const summary: Summary = { tenant_id: tenantId, created: 0, updated: 0, resolved: 0, stockout_risks: 0, expiry_risks: 0 };
  const now = Date.now();

  const planning: PlanningRow[] = await fetchAll((from, to) => {
    let q = supabase
      .from("v_inventory_planning")
      .select("store_id, material_id, sku, description, uom, available_qty, forecast_velocity_daily, safety_stock, reorder_point, lead_time_days, runout_days, unit_cost, stock_status, confidence_score")
      .eq("tenant_id", tenantId)
      .order("store_id")
      .order("material_id")
      .range(from, to);
    if (locationId) q = q.eq("store_id", locationId);
    return q;
  });
  const planningByKey = new Map(planning.map((p) => [`${p.store_id}|${p.material_id}`, p]));

  const horizon = new Date(now + EXPIRY_HORIZON_DAYS * 86_400_000).toISOString().slice(0, 10);
  const batches: Array<BatchRow & { store_id: string; material_id: string }> = await fetchAll((from, to) => {
    let q = supabase
      .from("inventory_batches")
      .select("id, store_id, material_id, batch_number, expiry_date, remaining_qty")
      .eq("tenant_id", tenantId)
      .eq("status", "active")
      .gt("remaining_qty", 0)
      .order("id")
      .range(from, to);
    if (locationId) q = q.eq("store_id", locationId);
    return q;
  });
  // Only materials with at least one batch inside the horizon need evaluating,
  // but FEFO needs all of that material's batches to allocate demand correctly.
  const expiringKeys = new Set(
    batches.filter((b) => b.expiry_date <= horizon).map((b) => `${b.store_id}|${b.material_id}`),
  );
  const batchesByKey = new Map<string, BatchRow[]>();
  for (const b of batches) {
    const key = `${b.store_id}|${b.material_id}`;
    if (!expiringKeys.has(key)) continue;
    if (!batchesByKey.has(key)) batchesByKey.set(key, []);
    batchesByKey.get(key)!.push(b);
  }

  const drafts = new Map<string, { type: "STOCKOUT_RISK" | "EXPIRY_RISK"; store_id: string; material_id: string; sku: string | null; draft: CaseDraft }>();
  for (const row of planning) {
    const draft = evaluateStockout(row, now);
    if (!draft) continue;
    summary.stockout_risks++;
    drafts.set(`STOCKOUT_RISK|${row.store_id}|${row.material_id}`, { type: "STOCKOUT_RISK", store_id: row.store_id, material_id: row.material_id, sku: row.sku, draft });
  }

  // Price and SKU for batch materials that may have no planning row.
  const missingMaterialIds = [...batchesByKey.keys()]
    .filter((k) => !planningByKey.has(k))
    .map((k) => k.split("|")[1]);
  const materialInfo = new Map<string, { sku: string; standard_price: number | null }>();
  for (let i = 0; i < missingMaterialIds.length; i += 200) {
    const { data, error } = await supabase
      .from("material_master")
      .select("id, sku, standard_price")
      .eq("tenant_id", tenantId)
      .in("id", missingMaterialIds.slice(i, i + 200));
    if (error) throw error;
    for (const m of data ?? []) materialInfo.set(m.id, m);
  }

  for (const [key, list] of batchesByKey) {
    const [storeId, materialId] = key.split("|");
    const p = planningByKey.get(key);
    const m = materialInfo.get(materialId);
    const velocity = p?.forecast_velocity_daily != null ? Number(p.forecast_velocity_daily) : null;
    const unitCost = p?.unit_cost != null ? Number(p.unit_cost) : m?.standard_price != null ? Number(m.standard_price) : null;
    const draft = evaluateExpiry(list, { velocity, unitCost, horizonDays: EXPIRY_HORIZON_DAYS }, now);
    if (!draft) continue;
    summary.expiry_risks++;
    drafts.set(`EXPIRY_RISK|${storeId}|${materialId}`, { type: "EXPIRY_RISK", store_id: storeId, material_id: materialId, sku: p?.sku ?? m?.sku ?? null, draft });
  }

  // Active cases of these types, to update instead of duplicating.
  const active = await fetchAll((from, to) => {
    let q = supabase
      .from("operational_cases")
      .select("id, case_type, location_id, material_id, status, assigned_user, severity")
      .eq("tenant_id", tenantId)
      .in("case_type", ["STOCKOUT_RISK", "EXPIRY_RISK"])
      .in("status", ACTIVE_CASE_STATUSES as unknown as string[])
      .order("detected_at", { ascending: true })
      .range(from, to);
    if (locationId) q = q.eq("location_id", locationId);
    return q;
  });
  const activeByKey = new Map<string, any>();
  for (const c of active) activeByKey.set(`${c.case_type}|${c.location_id}|${c.material_id}`, c);

  const nowIso = new Date(now).toISOString();
  for (const [key, d] of drafts) {
    const existing = activeByKey.get(key);
    if (existing) {
      // Keep a worked case's owner and status; refresh the figures. Severity
      // only escalates, so a case already in hand is not silently downgraded.
      const order = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];
      const severity = order.indexOf(d.draft.severity) > order.indexOf(existing.severity) ? d.draft.severity : existing.severity;
      const { error } = await supabase
        .from("operational_cases")
        .update({
          severity,
          financial_exposure: d.draft.financial_exposure,
          confidence: d.draft.confidence,
          recommended_action: d.draft.recommended_action,
          updated_at: nowIso,
        })
        .eq("id", existing.id);
      if (error) throw error;
      summary.updated++;
    } else {
      const { error } = await supabase.from("operational_cases").insert({
        tenant_id: tenantId,
        location_id: d.store_id,
        material_id: d.material_id,
        sku: d.sku,
        case_type: d.type,
        severity: d.draft.severity,
        status: "OPEN",
        financial_exposure: d.draft.financial_exposure,
        confidence: d.draft.confidence,
        detected_at: nowIso,
        due_at: d.draft.due_at,
        assigned_role: d.draft.assigned_role,
        recommended_action: d.draft.recommended_action,
      });
      if (error) throw error;
      summary.created++;
    }
  }

  // Risk gone: resolve cases nobody has picked up. Cases in hand stay with
  // their owner, who closes them from the Actions inbox.
  for (const [key, c] of activeByKey) {
    if (drafts.has(key) || c.status !== "OPEN" || c.assigned_user) continue;
    const { error } = await supabase
      .from("operational_cases")
      .update({
        status: "RESOLVED",
        resolved_at: nowIso,
        updated_at: nowIso,
        resolution: { auto_resolved: true, reason: "Risk no longer present at the last case-engine run" },
      })
      .eq("id", c.id)
      .eq("status", "OPEN");
    if (error) throw error;
    summary.resolved++;
  }

  return summary;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  const auth = await requireServiceCaller(req);
  if (!auth.ok) return authFailureResponse(auth, corsHeaders);

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  try {
    const payload = await req.json().catch(() => ({}));
    const tenantId: string | null = payload.tenant_id ?? null;
    const locationId: string | null = payload.location_id ?? null;
    if (tenantId && !UUID_RE.test(tenantId)) return json({ status: "error", message: "tenant_id must be a UUID" }, 400);
    if (locationId && !UUID_RE.test(locationId)) return json({ status: "error", message: "location_id must be a UUID" }, 400);
    if (locationId && !tenantId) return json({ status: "error", message: "location_id needs tenant_id" }, 400);

    let tenantIds: string[];
    if (tenantId) tenantIds = [tenantId];
    else {
      const { data, error } = await supabase.from("tenants").select("id");
      if (error) throw error;
      tenantIds = (data ?? []).map((t: { id: string }) => t.id);
    }

    const results: Array<Summary | { tenant_id: string; error: string }> = [];
    for (const t of tenantIds) {
      try {
        results.push(await evaluateTenant(supabase, t, locationId));
      } catch (err) {
        results.push({ tenant_id: t, error: (err as Error).message });
      }
    }
    const failed = results.filter((r) => "error" in r).length;
    return json({ status: failed ? "partial" : "success", tenants: results.length, failed, results }, failed && failed === results.length ? 500 : 200);
  } catch (err) {
    console.error("[case-engine] Error:", err);
    return json({ status: "error", message: (err as Error).message }, 500);
  }
});
