// /supabase/functions/count-approval-handler/index.ts
// SmartStock LiveRetail V2 — Count Approval & Adjustment Handler (Stage 6)
//
// Converts approved physical count observations into financial inventory adjustments:
// 1. Validates that the approving user has the required role per `approval_policies`.
// 2. Marks the `operational_cases` and `workflow_tasks` as APPROVED.
// 3. Emits a canonical `COUNT_ADJUSTMENT` event to `ingestion-gateway` with the approved signed variance.
// 4. The projection worker applies the delta to `inventory_position`.
// 5. Nothing is posted to SAP (docs/DECISIONS.md decision 0: SmartStock writes only
//    purchase requisitions). The response says so in `sap_posting`. The earlier
//    `enqueue_count_difference` call was removed; the SQL function and the
//    connector's physical inventory method remain but are dormant.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { STORE_REFUSAL, canAccessStore, requireAuth, resolveTenantScope, authFailureResponse, isAdmin } from "../_shared/security/require-auth.ts";
import { eventWasRecorded } from "../_shared/pos/held-events.ts";
import { canApprove, canReject } from "../_shared/approval/rules.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-tenant-id",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const auth = await requireAuth(req, { allowService: true });
  if (!auth.ok) return authFailureResponse(auth, corsHeaders);
  const scope = resolveTenantScope(auth.ctx, req.headers.get("x-tenant-id"));
  if (!scope.ok) return authFailureResponse(scope, corsHeaders);
  const APPROVER_ROLES = new Set(["store_manager", "district_manager", "regional_manager"]);
  if (!isAdmin(auth.ctx) && !(auth.ctx.role && APPROVER_ROLES.has(auth.ctx.role))) {
    return new Response(
      JSON.stringify({ error: "Forbidden: a manager role is required to approve count adjustments" }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 403 }
    );
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
  );

  try {
    const payload = await req.json().catch(() => ({}));
    const { case_id, task_id, approved, rejection_reason } = payload;
    // The approver is whoever is signed in, never a value from the request body.
    const approver_id = auth.ctx.userId ?? payload.approver_id ?? "service";

    if (!case_id) {
      return new Response(
        JSON.stringify({ error: "case_id is required" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
      );
    }

    // 1. Fetch case details
    const { data: opCase, error: caseErr } = await supabase
      .from("operational_cases")
      .select("*")
      .eq("id", case_id)
      .eq("tenant_id", scope.tenantId)
      .single();

    if (caseErr || !opCase) {
      return new Response(
        JSON.stringify({ error: "Operational case not found" }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 404 }
      );
    }

    if (!canAccessStore(auth.ctx, opCase.location_id)) {
      return new Response(
        JSON.stringify({ error: STORE_REFUSAL }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 403 }
      );
    }

    const refuse = (error: string) =>
      new Response(JSON.stringify({ error }), { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 409 });
    if (!(approved ? canApprove(opCase) : canReject(opCase))) {
      return refuse(`This case is not waiting for approval (it is ${String(opCase.status).replace(/_/g, " ").toLowerCase()})`);
    }
    const varianceDelta = Number(opCase.recommended_action?.variance_delta ?? opCase.recommended_action?.unexplained_units ?? 0);
    if (approved && !(Number.isFinite(varianceDelta) && varianceDelta !== 0)) {
      return refuse("This case has no difference to apply");
    }

    // Takes the case only if it has not changed since it was read, so that an
    // approval and a rejection arriving together cannot both act on it.
    const claim = async (values: Record<string, unknown>) => {
      const { data, error } = await supabase
        .from("operational_cases")
        .update({ ...values, updated_at: new Date().toISOString() })
        .eq("id", case_id)
        .eq("tenant_id", scope.tenantId)
        .eq("status", opCase.status)
        .eq("updated_at", opCase.updated_at)
        .select("id");
      if (error) throw error;
      return Boolean(data?.length);
    };

    // 2. Handle Rejection
    if (!approved) {
      const rejected = await claim({
        status: "REJECTED",
        resolution: { rejected_by: approver_id, reason: rejection_reason, rejected_at: new Date().toISOString() },
      });
      if (!rejected) return refuse("The case changed while you were rejecting it");

      if (task_id) {
        await supabase
          .from("workflow_tasks")
          .update({ status: "REJECTED", rejection_reason, updated_at: new Date().toISOString() })
          .eq("id", task_id)
          .eq("operational_case_id", case_id)
          .eq("tenant_id", scope.tenantId);
      }

      return new Response(
        JSON.stringify({ status: "rejected", case_id, message: "Count adjustment rejected; no inventory change made." }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 }
      );
    }

    // 3. Handle Approval: take the case before touching stock.
    if (!(await claim({ status: "APPROVED" }))) return refuse("The case changed while you were approving it");

    // 4. Emit canonical COUNT_ADJUSTMENT event via ingestion-gateway
    const gatewayUrl = `${Deno.env.get("SUPABASE_URL")}/functions/v1/ingestion-gateway`;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    const adjustmentEvent = {
      idempotency_key: `ADJUST__${opCase.tenant_id}__${opCase.id}__${Date.now()}`,
      event_type: "COUNT_ADJUSTMENT",
      tenant_id: opCase.tenant_id,
      location_id: opCase.location_id,
      material_id: opCase.material_id,
      source_system: "SYSTEM",
      source_event_id: `ADJ-${opCase.id.slice(0, 8)}`,
      business_timestamp: new Date().toISOString(),
      quantity_delta: Number(varianceDelta),
      correlation_id: opCase.id,
      reference_type: "COUNT_APPROVAL",
      reference_id: case_id,
      schema_version: "1.0",
      raw_payload: { case_id, approver_id, approved_at: new Date().toISOString() },
      metadata: { approver_id, original_case_type: opCase.case_type },
    };

    // If the entry is not recorded the case goes back to where it was.
    const release = () => supabase.from("operational_cases")
      .update({ status: opCase.status, updated_at: new Date().toISOString() })
      .eq("id", case_id).eq("tenant_id", scope.tenantId).eq("status", "APPROVED");

    const gatewayRes = await fetch(gatewayUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        "x-source-system": "SYSTEM",
        "x-tenant-id": opCase.tenant_id,
      },
      body: JSON.stringify(adjustmentEvent),
    }).catch(async (err) => { await release(); throw err; });

    const gatewayData = await gatewayRes.json().catch(() => ({}));
    if (!gatewayRes.ok || !eventWasRecorded(gatewayData)) {
      // The adjustment was not recorded, so the case must stay open: marking it
      // resolved would tell the manager the stock was corrected when it was not.
      console.error("[count-approval-handler] ingestion-gateway rejected adjustment:", gatewayRes.status, gatewayData);
      await release();
      return new Response(
        JSON.stringify({
          error: "The inventory adjustment could not be recorded; the case is unchanged.",
          gateway_status: gatewayRes.status,
          gateway_error: gatewayData?.error ?? gatewayData?.message ?? gatewayData?.validation_errors ?? null,
        }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 502 }
      );
    }

    // 5. Mark case & task as resolved
    await supabase
      .from("operational_cases")
      .update({
        status: "RESOLVED",
        resolved_at: new Date().toISOString(),
        resolution: {
          approved_by: approver_id,
          variance_adjusted: varianceDelta,
          adjustment_event_id: gatewayData?.event_id,
        },
        updated_at: new Date().toISOString(),
      })
      .eq("id", case_id);

    if (task_id) {
      await supabase
        .from("workflow_tasks")
        .update({
          status: "RESOLVED",
          approved_by: approver_id,
          approved_at: new Date().toISOString(),
          resolved_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq("id", task_id)
        .eq("operational_case_id", case_id)
        .eq("tenant_id", scope.tenantId);
    }

    return new Response(
      JSON.stringify({
        status: "approved_and_adjusted",
        case_id,
        variance_applied: varianceDelta,
        adjustment_event_id: gatewayData?.event_id,
        // docs/DECISIONS.md decision 0: SmartStock does not post stock corrections to SAP.
        sap_posting: { status: "not_posted", note: "SmartStock does not post stock corrections to SAP" },
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 }
    );
  } catch (err) {
    console.error("[count-approval-handler] Error:", err);
    return new Response(
      JSON.stringify({ status: "error", message: (err as Error).message }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
    );
  }
});
