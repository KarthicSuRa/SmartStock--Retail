// /supabase/functions/projection-worker/index.ts
// SmartStock LiveRetail V2 — Asynchronous Inventory Projection Worker
//
// Converts incoming inventory_events into real-time operational digital twin state
// in `inventory_position`. Supports both queue-driven async processing and full
// event replay via `rebuildInventoryProjection`.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { ProjectionRules, PositionState } from "../_shared/projection/rules.ts";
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
    const action = payload.action || "PROCESS_QUEUE";

    // -------------------------------------------------------------------------
    // ACTION 1: REBUILD PROJECTION FROM EVENT HISTORY (REPLAY)
    // -------------------------------------------------------------------------
    if (action === "REBUILD") {
      const { tenant_id, location_id, material_id } = payload;
      if (!tenant_id || !location_id || !material_id) {
        return new Response(
          JSON.stringify({ error: "tenant_id, location_id, and material_id are required for REBUILD" }),
          { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 400 }
        );
      }

      const rebuiltState = await rebuildInventoryProjection(supabase, tenant_id, location_id, material_id);
      return new Response(
        JSON.stringify({ status: "success", action: "REBUILD", result: rebuiltState }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 }
      );
    }

    // -------------------------------------------------------------------------
    // ACTION 2: PROCESS PENDING PROJECTION QUEUE
    // -------------------------------------------------------------------------
    // Items left in PROCESSING by a worker that crashed go back to the queue.
    await supabase
      .from("projection_queue")
      .update({ status: "PENDING", last_error: "Reclaimed after the worker stopped mid-item" })
      .eq("status", "PROCESSING")
      .lt("processed_at", new Date(Date.now() - 10 * 60_000).toISOString());

    const batchSize = Math.min(500, Math.max(1, Number(payload.batch_size) || 50));
    const { data: pending, error: fetchErr } = await supabase
      .from("projection_queue")
      .select("id")
      .eq("status", "PENDING")
      .order("created_at", { ascending: true })
      .limit(batchSize);
    if (fetchErr) throw fetchErr;
    if (!pending || pending.length === 0) {
      return new Response(
        JSON.stringify({ status: "success", processed: 0, queue_size: 0 }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 }
      );
    }

    // Claim atomically: only rows still PENDING are returned, so two workers
    // running at the same time never process the same item.
    const { data: claimed, error: claimErr } = await supabase
      .from("projection_queue")
      .update({ status: "PROCESSING", processed_at: new Date().toISOString() })
      .in("id", pending.map((p: { id: string }) => p.id))
      .eq("status", "PENDING")
      .select("*");
    if (claimErr) throw claimErr;
    const queueItems = (claimed ?? []).sort((a: any, b: any) =>
      String(a.created_at).localeCompare(String(b.created_at))
    );

    // Source details needed by the SAP checkpoint watermark guard.
    const eventIds = queueItems.map((q: any) => q.event_id);
    const eventsById = new Map<string, any>();
    for (let i = 0; i < eventIds.length; i += 200) {
      const { data: evs, error: evErr } = await supabase
        .from("inventory_events")
        .select("id, material_id, source_system, source_sequence, metadata, raw_payload, checkpoint_source_watermarks, quarantined")
        .in("id", eventIds.slice(i, i + 200));
      if (evErr) throw evErr;
      for (const e of evs ?? []) eventsById.set(e.id, e);
    }

    const materialCache = new Map<string, { sku: string; description: string | null; base_uom: string | null } | null>();
    const loadMaterial = async (tenantId: string, materialId: string) => {
      if (!materialCache.has(materialId)) {
        const { data } = await supabase
          .from("material_master")
          .select("sku, description, base_uom")
          .eq("tenant_id", tenantId)
          .eq("id", materialId)
          .maybeSingle();
        materialCache.set(materialId, data ?? null);
      }
      return materialCache.get(materialId) ?? null;
    };

    let processed = 0;
    let duplicates = 0;
    const failures: Array<{ id: string; error: string }> = [];

    for (const item of queueItems) {
      try {
        const event = eventsById.get(item.event_id);
        // Also covers jobs queued before 0950 or by an older gateway
        if (event?.quarantined) {
          await supabase
            .from("projection_queue")
            .update({ status: "COMPLETED", processed_at: new Date().toISOString(), last_error: "Skipped: event is quarantined" })
            .eq("id", item.id);
          continue;
        }
        let materialId: string | null = item.material_id ?? event?.material_id ?? null;
        if (!materialId) {
          const sku = event?.raw_payload?.sku || event?.raw_payload?.original_movement?.sku;
          if (sku) {
            const { data: m } = await supabase
              .from("material_master")
              .select("id")
              .eq("tenant_id", item.tenant_id)
              .eq("sku", sku)
              .maybeSingle();
            materialId = m?.id ?? null;
          }
        }
        if (!materialId) throw new Error("Event has no material and its SKU is not in the material master");

        const { outcome, removed } = await applyWithRetry(supabase, item, event, materialId, loadMaterial);
        if (outcome === "DUPLICATE") duplicates++;
        // Batch depletion (first expiry first out). Runs for DUPLICATE too: the
        // call is idempotent per event id, so it also repairs a crash between
        // the projection write and this step. An error fails the item and the
        // queue retries it.
        if (BATCH_CONSUMING_EVENTS.has(String(item.event_type)) && item.quantity_delta != null) {
          const qty = Math.abs(Number(item.quantity_delta));
          if (qty > 0) {
            const { error: fefoErr } = await supabase.rpc("consume_batches_fefo", {
              p_tenant: item.tenant_id,
              p_store: item.location_id,
              p_material: materialId,
              p_qty: qty,
              p_event_id: item.event_id,
            });
            if (fefoErr) throw new Error(`consume_batches_fefo failed: ${fefoErr.message}`);
          }
        }
        await supabase
          .from("projection_queue")
          .update({
            status: "COMPLETED",
            processed_at: new Date().toISOString(),
            last_error: null,
            // What really left stock (it never goes below zero): used to undo a
            // write-off and to work out past stock.
            ...(removed !== null && ["SALE", "DAMAGE", "EXPIRY", "TRANSFER_OUT"].includes(String(item.event_type)) ? { applied_delta: removed } : {}),
          })
          .eq("id", item.id);
        processed++;
      } catch (err) {
        const message = (err as Error).message ?? String(err);
        console.error(`[projection-worker] queue item ${item.id} failed:`, message);
        failures.push({ id: item.id, error: message });
        const attempts = Number(item.attempts ?? 0) + 1;
        // Transient failures are retried; after MAX_ATTEMPTS the item stays
        // FAILED with its real error for an operator to inspect.
        await supabase
          .from("projection_queue")
          .update({
            status: attempts >= MAX_ATTEMPTS ? "FAILED" : "PENDING",
            attempts,
            last_error: message.slice(0, 1000),
          })
          .eq("id", item.id);
      }
    }

    return new Response(
      JSON.stringify({
        status: failures.length ? "partial" : "success",
        claimed: queueItems.length,
        processed,
        duplicates,
        failed: failures.length,
        failures: failures.slice(0, 20),
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 }
    );
  } catch (err) {
    console.error("[projection-worker] Worker error:", err);
    return new Response(
      JSON.stringify({ status: "error", message: (err as Error).message }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
    );
  }
});


const MAX_ATTEMPTS = 5;
// Sales and write-offs (damage, expiry) take stock out of the oldest batch first.
// Returns add nothing back: the batch they came from is unknown.
const BATCH_CONSUMING_EVENTS = new Set(["SALE", "DAMAGE", "EXPIRY"]);
const MAX_CONFLICT_RETRIES = 5;

function toState(pos: any | null): PositionState {
  return pos
    ? {
        erp_checkpoint_qty: Number(pos.erp_checkpoint_qty ?? 0),
        estimated_on_hand: Number(pos.estimated_on_hand ?? 0),
        sellable_qty: Number(pos.sellable_qty ?? 0),
        reserved_qty: Number(pos.reserved_qty ?? 0),
        in_transit_qty: Number(pos.in_transit_qty ?? 0),
        last_physical_count_qty: pos.last_physical_count_qty,
        last_physical_count_at: pos.last_physical_count_at,
        confidence_score: pos.confidence_score != null ? Number(pos.confidence_score) : 100,
        reconciliation_status: pos.reconciliation_status || "PENDING_RECONCILIATION",
        projection_version: Number(pos.projection_version ?? 1),
        checkpoint_watermark: pos.checkpoint_watermark ?? null,
        checkpoint_source_watermarks: pos.checkpoint_source_watermarks ?? null,
      }
    : {
        erp_checkpoint_qty: 0,
        estimated_on_hand: 0,
        sellable_qty: 0,
        reserved_qty: 0,
        in_transit_qty: 0,
        confidence_score: 100,
        reconciliation_status: "PENDING_RECONCILIATION",
        projection_version: 0,
        checkpoint_watermark: null,
        checkpoint_source_watermarks: null,
      };
}

/**
 * Read-apply-write with optimistic concurrency: the write succeeds only if the
 * position is still at the version that was read; otherwise re-read and retry.
 */
async function applyWithRetry(
  supabase: SupabaseClient,
  item: any,
  event: any,
  materialId: string,
  loadMaterial: (tenantId: string, materialId: string) => Promise<{ sku: string; description: string | null; base_uom: string | null } | null>,
): Promise<{ outcome: "APPLIED" | "DUPLICATE"; removed: number | null }> {
  for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
    const { data: pos, error: posErr } = await supabase
      .from("inventory_position")
      .select("*")
      .eq("tenant_id", item.tenant_id)
      .eq("location_id", item.location_id)
      .eq("material_id", materialId)
      .maybeSingle();
    if (posErr) throw posErr;

    const current = toState(pos);
    const next = ProjectionRules.applyEvent(current, {
      event_id: item.event_id,
      event_type: item.event_type,
      quantity_delta: item.quantity_delta != null ? Number(item.quantity_delta) : null,
      business_timestamp: item.business_timestamp,
      source_system: event?.source_system,
      source_sequence: event?.source_sequence ?? null,
      location_id: item.location_id,
      checkpoint_source_watermarks: event?.checkpoint_source_watermarks ?? null,
      metadata: event?.metadata ?? undefined,
    });

    let sku = pos?.sku as string | undefined;
    let productName = pos?.product_name as string | undefined;
    let uom = pos?.uom as string | undefined;
    if (!pos) {
      const material = await loadMaterial(item.tenant_id, materialId);
      if (!material) throw new Error(`Material ${materialId} is not in this tenant's material master`);
      sku = material.sku;
      productName = material.description ?? material.sku;
      uom = material.base_uom ?? "PC";
    }

    const { data: result, error } = await supabase.rpc("apply_projection_event_v2", {
      p_event_id: item.event_id,
      p_tenant_id: item.tenant_id,
      p_location_id: item.location_id,
      p_material_id: materialId,
      p_expected_version: pos ? Number(pos.projection_version) : null,
      p_sku: sku,
      p_product_name: productName,
      p_uom: uom,
      p_erp_checkpoint_qty: next.erp_checkpoint_qty,
      p_estimated_on_hand: next.estimated_on_hand,
      p_sellable_qty: next.sellable_qty,
      p_reserved_qty: next.reserved_qty,
      p_in_transit_qty: next.in_transit_qty,
      p_last_physical_count_qty: next.last_physical_count_qty ?? null,
      p_last_physical_count_at: next.last_physical_count_at ?? null,
      p_reconciliation_status: next.reconciliation_status,
      p_business_timestamp: item.business_timestamp,
      p_projection_version: pos ? Number(pos.projection_version) + 1 : 1,
      p_checkpoint_watermark: next.checkpoint_watermark ?? null,
      p_checkpoint_source_watermarks: next.checkpoint_source_watermarks ?? null,
    });
    // No fallback write: applying the event outside the RPC would bypass the
    // idempotency registry and double-count it when the item is retried.
    if (error) throw new Error(`apply_projection_event_v2 failed: ${error.message}`);
    if (result === "APPLIED") return { outcome: result, removed: current.estimated_on_hand - next.estimated_on_hand };
    if (result === "DUPLICATE") return { outcome: result, removed: null };
    // CONFLICT: another worker moved the position; loop re-reads it.
  }
  throw new Error(`Position kept changing; gave up after ${MAX_CONFLICT_RETRIES} attempts`);
}

/**
 * Replays all historical events in ascending order to rebuild the operational
 * digital twin. Used to repair a position after a bad event is invalidated.
 */
async function rebuildInventoryProjection(
  supabase: SupabaseClient,
  tenantId: string,
  locationId: string,
  materialId: string
): Promise<PositionState> {
  const { data: material, error: mErr } = await supabase
    .from("material_master")
    .select("sku, description, base_uom")
    .eq("tenant_id", tenantId)
    .eq("id", materialId)
    .maybeSingle();
  if (mErr) throw mErr;
  if (!material) throw new Error(`Material ${materialId} is not in this tenant's material master`);

  const { data: existing } = await supabase
    .from("inventory_position")
    .select("projection_version")
    .eq("tenant_id", tenantId)
    .eq("location_id", locationId)
    .eq("material_id", materialId)
    .maybeSingle();

  let state: PositionState = toState(null);
  let lastEvent: { id: string; business_timestamp: string } | null = null;
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data: events, error } = await supabase
      .from("inventory_events")
      .select("id, event_type, quantity_delta, business_timestamp, source_system, source_sequence, metadata, checkpoint_source_watermarks")
      .eq("tenant_id", tenantId)
      .eq("location_id", locationId)
      .eq("material_id", materialId)
      .not("sequence_status", "in", "(INVALID,DUPLICATE)")
      .not("quarantined", "is", true)
      .order("business_timestamp", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw error;
    for (const event of events ?? []) {
      state = ProjectionRules.applyEvent(state, {
        event_id: event.id,
        event_type: event.event_type,
        quantity_delta: event.quantity_delta != null ? Number(event.quantity_delta) : null,
        business_timestamp: event.business_timestamp,
        source_system: event.source_system,
        source_sequence: event.source_sequence ?? null,
        location_id: locationId,
        checkpoint_source_watermarks: event.checkpoint_source_watermarks ?? null,
        metadata: event.metadata ?? undefined,
      });
      lastEvent = { id: event.id, business_timestamp: event.business_timestamp };
    }
    if (!events || events.length < PAGE) break;
  }

  // Version keeps increasing so concurrent queue workers see the rebuild as a change.
  state.projection_version = Number(existing?.projection_version ?? 0) + 1;

  const { error: upErr } = await supabase.from("inventory_position").upsert(
    {
      tenant_id: tenantId,
      location_id: locationId,
      material_id: materialId,
      sku: material.sku,
      product_name: material.description ?? material.sku,
      uom: material.base_uom ?? "PC",
      erp_checkpoint_qty: state.erp_checkpoint_qty,
      estimated_on_hand: state.estimated_on_hand,
      sellable_qty: state.sellable_qty,
      reserved_qty: state.reserved_qty,
      in_transit_qty: state.in_transit_qty,
      last_physical_count_qty: state.last_physical_count_qty ?? null,
      last_physical_count_at: state.last_physical_count_at ?? null,
      reconciliation_status: state.reconciliation_status,
      projection_version: state.projection_version,
      checkpoint_watermark: state.checkpoint_watermark ?? null,
      checkpoint_source_watermarks: state.checkpoint_source_watermarks ?? null,
      last_event_id: lastEvent?.id ?? null,
      last_event_at: lastEvent?.business_timestamp ?? null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "tenant_id,location_id,material_id" }
  );
  if (upErr) throw upErr;

  return state;
}
