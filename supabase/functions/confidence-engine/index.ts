// /supabase/functions/confidence-engine/index.ts
// SmartStock LiveRetail V2 — Rule-Based Inventory Confidence Engine (Phase 6)
//
// Answers: "How much should we trust this inventory quantity?"
// Evaluates explicit signals and writes back a 0-100 score + explanation JSON.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { requireServiceCaller, authFailureResponse } from "../_shared/security/require-auth.ts"

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-tenant-id",
};

export interface ConfidenceEvaluation {
  score: number;
  classification: "HIGH" | "MEDIUM" | "LOW";
  reasons: string[];
}

export function evaluateConfidence(signals: {
  daysSincePhysicalCount?: number | null;
  hasUnexplainedSapVariance: boolean;
  hasPendingOfflineEvents: boolean;
  hasSequenceGap: boolean;
  hasRecentShrinkAnomaly: boolean;
}): ConfidenceEvaluation {
  let score = 100;
  const reasons: string[] = [];

  // 1. Age of physical count
  if (signals.daysSincePhysicalCount != null) {
    if (signals.daysSincePhysicalCount > 30) {
      score -= 20;
      reasons.push(`Physical count is over 30 days old (${signals.daysSincePhysicalCount} days)`);
    } else if (signals.daysSincePhysicalCount > 7) {
      score -= 10;
      reasons.push(`Physical count is ${signals.daysSincePhysicalCount} days old`);
    } else if (signals.daysSincePhysicalCount <= 3) {
      score = Math.min(100, score + 10);
      reasons.push(`Count recently verified (${signals.daysSincePhysicalCount} days ago)`);
    }
  } else {
    score -= 15;
    reasons.push("No physical cycle count on record");
  }

  // 2. Unexplained ERP variance
  if (signals.hasUnexplainedSapVariance) {
    score -= 25;
    reasons.push("Unexplained SAP baseline variance detected");
  }

  // 3. Pending offline mutations
  if (signals.hasPendingOfflineEvents) {
    score -= 10;
    reasons.push("Stock movements received but not yet applied to this position (queued or failed)");
  }

  // 4. Sequence gaps
  if (signals.hasSequenceGap) {
    score -= 10;
    reasons.push("Sequence gap in a source feed for this store in the last 7 days");
  }

  // 5. Shrink anomaly
  if (signals.hasRecentShrinkAnomaly) {
    score -= 15;
    reasons.push("Damage/expiry write-offs in the last 7 days well above this item's usual rate");
  }

  // Clamp 0-100
  score = Math.max(0, Math.min(100, score));

  let classification: "HIGH" | "MEDIUM" | "LOW" = "HIGH";
  if (score < 70) {
    classification = "LOW";
  } else if (score < 90) {
    classification = "MEDIUM";
  }

  if (reasons.length === 0) {
    reasons.push("All integrity checks healthy; zero discrepancies");
  }

  return { score, classification, reasons };
}

/**
 * Shrink spike: write-offs (DAMAGE + EXPIRY units) in the last 7 days are at
 * least 3 units and more than three times the item's usual weekly rate over
 * the 28 days before. With no prior write-offs, 3 units in a week is a spike.
 */
export function isShrinkSpike(last7Units: number, prior28Units: number): boolean {
  if (last7Units < 3) return false;
  const usualWeekly = prior28Units / 4;
  return last7Units > 3 * usualWeekly;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 1000;
const DAY_MS = 86_400_000;
const ACTIVE_CASE_STATUSES = ["OPEN", "ASSIGNED", "IN_PROGRESS", "AWAITING_APPROVAL"];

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

// deno-lint-ignore no-explicit-any
async function evaluateTenant(supabase: any, tenantId: string, locationId?: string, materialId?: string) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const key = (l: string, m: string) => `${l}|${m}`;

  const positions = await fetchAll((from, to) => {
    let q = supabase
      .from("inventory_position")
      .select("tenant_id, location_id, material_id, sku, last_physical_count_at, reconciliation_status")
      .eq("tenant_id", tenantId)
      .order("location_id")
      .order("material_id")
      .range(from, to);
    if (locationId) q = q.eq("location_id", locationId);
    if (materialId) q = q.eq("material_id", materialId);
    return q;
  });

  // Movements not yet (or never successfully) applied to the position.
  const unapplied = new Set(
    (await fetchAll((from, to) => {
      let q = supabase
        .from("projection_queue")
        .select("location_id, material_id")
        .eq("tenant_id", tenantId)
        .in("status", ["PENDING", "PROCESSING", "FAILED"])
        .order("id")
        .range(from, to);
      if (locationId) q = q.eq("location_id", locationId);
      return q;
    })).map((r) => key(r.location_id, r.material_id)),
  );

  // Feed sequence gaps are per store and source, so they affect every item there.
  const gapLocations = new Set(
    (await fetchAll((from, to) => {
      let q = supabase
        .from("inventory_events")
        .select("location_id")
        .eq("tenant_id", tenantId)
        .eq("sequence_status", "GAP_DETECTED")
        .gte("received_timestamp", new Date(now - 7 * DAY_MS).toISOString())
        .order("id")
        .range(from, to);
      if (locationId) q = q.eq("location_id", locationId);
      return q;
    })).map((r) => r.location_id),
  );

  // Write-offs over the last 35 days, split into last 7 and the 28 before.
  const shrink = new Map<string, { last7: number; prior28: number }>();
  const cutoff7 = now - 7 * DAY_MS;
  // Write-offs that were undone say nothing about shrinkage.
  const undone = new Set((await fetchAll((from, to) =>
    supabase
      .from("inventory_events")
      .select("reference_id")
      .eq("tenant_id", tenantId)
      .eq("reference_type", "DAMAGE_UNDO")
      .gte("business_timestamp", new Date(now - 36 * DAY_MS).toISOString())
      .order("id")
      .range(from, to)
  )).map((r: any) => r.reference_id));
  for (const e of await fetchAll((from, to) => {
    let q = supabase
      .from("inventory_events")
      .select("id, location_id, material_id, quantity_delta, business_timestamp")
      .eq("tenant_id", tenantId)
      .in("event_type", ["DAMAGE", "EXPIRY"])
      .not("sequence_status", "in", "(DUPLICATE,INVALID)")
      .gte("business_timestamp", new Date(now - 35 * DAY_MS).toISOString())
      .order("id")
      .range(from, to);
    if (locationId) q = q.eq("location_id", locationId);
    return q;
  })) {
    if (undone.has(e.id)) continue;
    const k = key(e.location_id, e.material_id);
    const agg = shrink.get(k) ?? { last7: 0, prior28: 0 };
    const units = Math.abs(Number(e.quantity_delta ?? 0));
    if (new Date(e.business_timestamp).getTime() >= cutoff7) agg.last7 += units;
    else agg.prior28 += units;
    shrink.set(k, agg);
  }

  const activeCases = await fetchAll((from, to) => {
    let q = supabase
      .from("operational_cases")
      .select("id, location_id, material_id, status, assigned_user")
      .eq("tenant_id", tenantId)
      .eq("case_type", "INVENTORY_UNCERTAINTY")
      .in("status", ACTIVE_CASE_STATUSES)
      .order("id")
      .range(from, to);
    if (locationId) q = q.eq("location_id", locationId);
    if (materialId) q = q.eq("material_id", materialId);
    return q;
  });
  const caseByKey = new Map(activeCases.map((c) => [key(c.location_id, c.material_id), c]));

  let evaluated = 0, low = 0, casesCreated = 0, casesUpdated = 0, casesResolved = 0;
  for (const pos of positions) {
    const k = key(pos.location_id, pos.material_id);
    const daysSinceCount = pos.last_physical_count_at
      ? Math.floor((now - new Date(pos.last_physical_count_at).getTime()) / DAY_MS)
      : null;
    const sh = shrink.get(k);

    const evalResult = evaluateConfidence({
      daysSincePhysicalCount: daysSinceCount,
      hasUnexplainedSapVariance: pos.reconciliation_status === "UNEXPLAINED_VARIANCE",
      hasPendingOfflineEvents: unapplied.has(k),
      hasSequenceGap: gapLocations.has(pos.location_id),
      hasRecentShrinkAnomaly: sh ? isShrinkSpike(sh.last7, sh.prior28) : false,
    });

    const { error: upErr } = await supabase
      .from("inventory_position")
      .update({
        confidence_score: evalResult.score,
        confidence_classification: evalResult.classification,
        confidence_explanation: {
          score: evalResult.score,
          classification: evalResult.classification,
          reasons: evalResult.reasons,
          evaluated_at: nowIso,
        },
      })
      .eq("tenant_id", pos.tenant_id)
      .eq("location_id", pos.location_id)
      .eq("material_id", pos.material_id);
    if (upErr) throw upErr;
    evaluated++;

    const existing = caseByKey.get(k);
    if (evalResult.classification === "LOW") {
      low++;
      const action = { action: "CYCLE_COUNT_REQUIRED", reasons: evalResult.reasons };
      if (existing?.status === "AWAITING_APPROVAL") {
        // A count is waiting for a manager: keep its counted difference.
        await supabase
          .from("operational_cases")
          .update({ confidence: evalResult.score, updated_at: nowIso })
          .eq("id", existing.id);
        casesUpdated++;
      } else if (existing) {
        await supabase
          .from("operational_cases")
          .update({ confidence: evalResult.score, recommended_action: action, updated_at: nowIso })
          .eq("id", existing.id);
        casesUpdated++;
      } else {
        const { error } = await supabase.from("operational_cases").insert({
          tenant_id: pos.tenant_id,
          case_type: "INVENTORY_UNCERTAINTY",
          severity: evalResult.score < 50 ? "HIGH" : "MEDIUM",
          status: "OPEN",
          location_id: pos.location_id,
          material_id: pos.material_id,
          sku: pos.sku,
          confidence: evalResult.score,
          // Exposure of an uncertain count is not known until it is counted.
          financial_exposure: null,
          detected_at: nowIso,
          due_at: new Date(now + 48 * 3600_000).toISOString(),
          assigned_role: "store_manager",
          recommended_action: action,
        });
        if (error) throw error;
        casesCreated++;
      }
    } else if (existing && existing.status === "OPEN" && !existing.assigned_user) {
      await supabase
        .from("operational_cases")
        .update({
          status: "RESOLVED",
          resolved_at: nowIso,
          updated_at: nowIso,
          resolution: { auto_resolved: true, reason: `Confidence back to ${evalResult.classification} (${evalResult.score})` },
        })
        .eq("id", existing.id)
        .eq("status", "OPEN");
      casesResolved++;
    }
  }

  return { tenant_id: tenantId, positions_evaluated: evaluated, low_confidence: low, cases_created: casesCreated, cases_updated: casesUpdated, cases_resolved: casesResolved };
}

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

  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { headers: { ...corsHeaders, "Content-Type": "application/json" }, status });

  try {
    const payload = await req.json().catch(() => ({}));
    const { tenant_id, location_id, material_id } = payload;
    for (const [name, v] of [["tenant_id", tenant_id], ["location_id", location_id], ["material_id", material_id]]) {
      if (v && !UUID_RE.test(v)) return reply({ status: "error", message: `${name} must be a UUID` }, 400);
    }
    if ((location_id || material_id) && !tenant_id) {
      return reply({ status: "error", message: "location_id/material_id need tenant_id" }, 400);
    }

    let tenantIds: string[] = tenant_id ? [tenant_id] : [];
    if (!tenant_id) {
      const { data, error } = await supabase.from("tenants").select("id");
      if (error) throw error;
      tenantIds = (data ?? []).map((t: { id: string }) => t.id);
    }

    const results = [];
    for (const t of tenantIds) {
      try {
        results.push(await evaluateTenant(supabase, t, location_id, material_id));
      } catch (err) {
        results.push({ tenant_id: t, error: (err as Error).message });
      }
    }
    const failed = results.filter((r) => "error" in r).length;
    const evaluated = results.reduce((n, r: any) => n + (r.positions_evaluated ?? 0), 0);
    return reply({ status: failed ? "partial" : "success", positions_evaluated: evaluated, results }, failed && failed === results.length ? 500 : 200);
  } catch (err) {
    console.error("[confidence-engine] Error:", err);
    return reply({ status: "error", message: (err as Error).message }, 500);
  }
});
