// /supabase/functions/posting-worker/index.ts
// SmartStock LiveRetail V2 — Durable Enterprise Posting Worker
//
// Processes `integration_outbox` jobs safely:
// - Claims jobs optimistically so two workers cannot post the same job
// - Executes posting via the ERP adapter
// - Never invents a document number: if SAP did not return one, the job is not
//   marked COMPLETED
// - Distinguishes "SAP rejected this" (dead letter) from "we do not know
//   whether SAP committed" (OUTCOME_UNKNOWN, never auto-retried)
// - Applies exponential backoff with jitter

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { AdapterFactory } from "../_shared/erp-adapter/factory.ts";
import { PostingStatusResult } from "../_shared/erp-adapter/types.ts";
import { isOutcomeUnknown, isNonRetryable, NonRetryableError, OutcomeUnknownError, SapWriteNotAllowedError } from "../_shared/erp-adapter/errors.ts";
import { assertSapWriteAllowed, writeKindForOperation } from "../_shared/erp-adapter/write-policy.ts";
import { systemOrAdminOnly, requireAuth, authFailureResponse } from "../_shared/security/require-auth.ts";
import { decideCountPosting } from "../_shared/reconciliation/count-posting.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-tenant-id",
};

const DEFAULT_MAX_ATTEMPTS = 8;
/** Hold count differences worth more than this unless the tenant set automation_controls.limit_value (decision 1). */
const DEFAULT_COUNT_POST_VALUE_LIMIT = 500;
const DEFAULT_STORAGE_LOCATION = "0001";

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  // Scheduled invocation, but still authenticated: an open endpoint here lets
  // anyone drain the outbox into SAP.
  const auth = await requireAuth(req, { allowService: true });
  if (!auth.ok) return authFailureResponse(auth, corsHeaders);
  const notAllowed = systemOrAdminOnly(auth.ctx, corsHeaders);
  if (notAllowed) return notAllowed;

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  try {
    const payload = await req.json().catch(() => ({}));
    const batchLimit = Number(payload.batch_limit ?? 10);
    const workerId = `worker_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;

    // 1. Find candidate jobs. Claiming happens below, per job, so the read does
    //    not need to be atomic by itself.
    const now = new Date().toISOString();
    const { data: candidates, error: claimErr } = await supabase
      .from("integration_outbox")
      .select("*")
      .in("status", ["PENDING", "RETRYING"])
      .lte("next_attempt_at", now)
      .order("next_attempt_at", { ascending: true })
      .limit(batchLimit);

    if (claimErr) throw claimErr;

    let successCount = 0;
    let failedCount = 0;
    let unknownCount = 0;
    let deadLetterCount = 0;
    let skippedCount = 0;
    let heldCount = 0;
    let cancelledCount = 0;

    for (const job of candidates || []) {
      // 2. Optimistic claim: the update only applies while the row is still
      //    PENDING/RETRYING. If another worker won the race, zero rows come
      //    back and we must not post.
      const { data: claimed } = await supabase
        .from("integration_outbox")
        .update({
          status: "PROCESSING",
          locked_at: new Date().toISOString(),
          locked_by: workerId,
          attempts: (job.attempts || 0) + 1,
        })
        .eq("id", job.id)
        .in("status", ["PENDING", "RETRYING"])
        .select("id");

      if (!claimed || claimed.length === 0) {
        skippedCount++;
        continue;
      }

      const currentAttempt = (job.attempts || 0) + 1;
      const maxAttempts = Number(job.max_attempts ?? DEFAULT_MAX_ATTEMPTS);

      try {
        const adapter = await AdapterFactory.getAdapterForTenant(job.tenant_id, supabase);
        const simulated = adapter.simulated;

        // Decision 0: refuse operations the SAP write policy does not allow
        // before any SAP read or write. The adapter enforces the same policy;
        // checking here keeps a refused job from being held, retried or probed.
        const writeKind = writeKindForOperation(job.operation_type);
        if (writeKind && !simulated) {
          const { data: policyCfg, error: policyErr } = await supabase
            .from("erp_configurations")
            .select("metadata")
            .eq("tenant_id", job.tenant_id)
            .eq("connection_status", "active")
            .maybeSingle();
          if (policyErr) throw new Error(`erp_configurations read failed: ${policyErr.message}`);
          assertSapWriteAllowed(policyCfg?.metadata, writeKind);
        }

        if (job.operation_type === "POST_GOODS_ISSUE_551") {
          const movements = job.payload?.movements || [];
          if (movements.length === 0) {
            throw new Error(`Outbox job ${job.id} has no movements to post.`);
          }

          const result = await adapter.postInventoryMovements(movements);

          if (result.succeeded === result.total && result.succeeded > 0) {
            const documentNumbers = result.items
              .map((i) => i.erp_document_number)
              .filter((n): n is string => Boolean(n));

            // A "success" without a document number is not a completion: it is
            // an unverified claim. Refuse to record it.
            if (documentNumbers.length !== result.total) {
              throw new Error(
                `SAP reported success for ${result.total} movement(s) but returned ${documentNumbers.length} document number(s).`,
              );
            }

            await supabase
              .from("integration_outbox")
              .update({
                status: "COMPLETED",
                completed_at: new Date().toISOString(),
                // A mock adapter creates no ERP document, so there is no ERP
                // document number to record. Storing a synthetic one in this
                // column would be indistinguishable from a real posting later.
                external_document_id: simulated ? null : documentNumbers.join(","),
                last_error_details: simulated
                  ? {
                      simulated: true,
                      note: "Mock adapter: no ERP document was created.",
                      mock_reference: documentNumbers.join(","),
                    }
                  : null,
              })
              .eq("id", job.id);
            successCount++;
          } else {
            const failures = result.items
              .filter((i) => i.status !== "success")
              .map((i) => i.error)
              .filter(Boolean);
            throw new Error(
              failures.length > 0
                ? failures.join("; ")
                : `SAP accepted ${result.succeeded}/${result.total} movement(s).`,
            );
          }
        } else if (job.operation_type === "CREATE_PURCHASE_ORDER_NB" || job.operation_type === "CREATE_STO_UB") {
          const po = job.payload?.purchase_order;
          if (!po) throw new Error(`Outbox job ${job.id} has no purchase_order payload.`);

          // STOs must not be silently downgraded to a normal PO; the adapter
          // rejects them explicitly and that message is surfaced here.
          const result = await adapter.postPurchaseOrder(po);

          if (result.success && result.erp_po_number) {
            await supabase
              .from("integration_outbox")
              .update({
                status: "COMPLETED",
                completed_at: new Date().toISOString(),
                external_document_id: simulated ? null : result.erp_po_number,
                last_error_details: simulated
                  ? {
                      simulated: true,
                      note: "Mock adapter: no ERP document was created.",
                      mock_reference: result.erp_po_number,
                    }
                  : null,
              })
              .eq("id", job.id);
            successCount++;
          } else if (result.success) {
            throw new Error("ERP reported PO success but returned no purchase order number.");
          } else {
            throw new Error((result.errors || ["ERP PO creation failed"]).join("; "));
          }
        } else if (job.operation_type === "POST_PHYSICAL_INVENTORY_DIFF") {
          const p = job.payload ?? {};
          const qty = Number(p.counted_qty);
          const countedAt = p.counted_at ? Date.parse(String(p.counted_at)) : NaN;
          if (
            !p.plant || !p.material || !p.uom || !p.store_id || !p.material_id || !p.sku ||
            p.counted_qty == null || !Number.isFinite(qty) || !Number.isFinite(countedAt)
          ) {
            throw new NonRetryableError(
              `Outbox job ${job.id} has an incomplete physical inventory payload (plant, store_id, material, material_id, sku, uom, counted_qty and counted_at are required).`,
            );
          }

          // Where and how much to post is decided now, against SAP as it is now
          // (decision 1): the count is a whole-store count adjusted to what SAP
          // has not been told yet, posted to the sales storage location.
          const { data: erpConfig, error: erpConfigErr } = await supabase
            .from("erp_configurations")
            .select("metadata")
            .eq("tenant_id", job.tenant_id)
            .eq("connection_status", "active")
            .maybeSingle();
          if (erpConfigErr) throw new Error(`erp_configurations read failed: ${erpConfigErr.message}`);
          const { data: control, error: controlErr } = await supabase
            .from("automation_controls")
            .select("limit_value")
            .eq("tenant_id", job.tenant_id)
            .eq("control_key", "sap_post_count_differences")
            .maybeSingle();
          if (controlErr) throw new Error(`automation_controls read failed: ${controlErr.message}`);
          const limitValue = control?.limit_value == null ? DEFAULT_COUNT_POST_VALUE_LIMIT : Number(control.limit_value);

          const decision = await decideCountPosting(supabase, adapter, {
            tenantId: job.tenant_id,
            storeId: String(p.store_id),
            plant: String(p.plant),
            material: String(p.material),
            materialId: String(p.material_id),
            sku: String(p.sku),
            countedQty: qty,
            countedAt: new Date(countedAt).toISOString(),
            released: Boolean(p.release?.released_at),
          }, {
            defaultStorageLocation: String(erpConfig?.metadata?.sap_defaults?.defaultStorageLocation || DEFAULT_STORAGE_LOCATION),
            limitValue,
          });

          if (decision.action === "hold") {
            // Nothing has been written to SAP. An administrator releases or
            // cancels it on the Failed SAP Work page.
            await supabase
              .from("integration_outbox")
              .update({
                status: "MANUAL_REVIEW",
                locked_at: null,
                locked_by: null,
                last_error_code: "HELD_FOR_REVIEW",
                last_error_details: {
                  held: true,
                  reason_code: decision.reasonCode,
                  message: decision.message,
                  ...decision.details,
                  held_at: new Date().toISOString(),
                },
              })
              .eq("id", job.id);
            heldCount++;
            continue;
          }
          if (decision.action === "refuse") {
            throw new NonRetryableError(decision.message);
          }

          const result = await adapter.postPhysicalInventoryDifference({
            idempotency_key: job.idempotency_key,
            reference: String(p.reference ?? ""),
            plant: String(p.plant),
            storage_location: decision.storageLocation,
            material: String(p.material),
            counted_qty: decision.quantity,
            uom: String(p.uom),
            expected_qty: p.expected_qty == null ? undefined : Number(p.expected_qty),
          });

          if (result.success && (simulated || result.simulated)) {
            // The mock adapter creates no SAP document and returns no number;
            // none is recorded.
            await supabase
              .from("integration_outbox")
              .update({
                status: "COMPLETED",
                completed_at: new Date().toISOString(),
                external_document_id: null,
                last_error_details: {
                  simulated: true,
                  note: "Mock adapter: no SAP physical inventory document was created.",
                  ...decision.details,
                },
              })
              .eq("id", job.id);
            successCount++;
          } else if (result.success && result.document_number) {
            await supabase
              .from("integration_outbox")
              .update({
                status: "COMPLETED",
                completed_at: new Date().toISOString(),
                external_document_id: result.fiscal_year
                  ? `${result.document_number}/${result.fiscal_year}`
                  : result.document_number,
                last_error_details: {
                  ...decision.details,
                  physical_inventory_document: result.document_number,
                  fiscal_year: result.fiscal_year ?? null,
                  material_document: result.material_document ?? null,
                  material_document_year: result.material_document_year ?? null,
                },
              })
              .eq("id", job.id);
            successCount++;
          } else if (result.success) {
            // "Success" without a document number is not a completion, and a
            // document may exist: never retry it automatically.
            throw new OutcomeUnknownError(
              "SAP reported physical inventory success but returned no document number; check SAP before retrying.",
            );
          } else {
            // The adapter refused or SAP rejected before creating anything.
            throw new NonRetryableError((result.errors || ["SAP physical inventory posting failed"]).join("; "));
          }
        } else {
          throw new Error(`Unsupported operation_type '${job.operation_type}' for outbox job ${job.id}.`);
        }
      } catch (err: any) {
        // ---- Refused by the SAP write policy (decision 0) -----------------
        // Nothing was sent. Cancel it: retrying cannot help and a person has
        // nothing to reconcile.
        if (err instanceof SapWriteNotAllowedError || err?.name === "SapWriteNotAllowedError") {
          await supabase
            .from("integration_outbox")
            .update({
              status: "CANCELLED",
              locked_at: null,
              locked_by: null,
              last_error_code: "WRITE_NOT_ALLOWED",
              last_error_details: { error: err.message, attempt: currentAttempt, cancelled_at: new Date().toISOString() },
            })
            .eq("id", job.id);
          cancelledCount++;
          continue;
        }

        // ---- "We do not know whether SAP committed" -----------------------
        if (isOutcomeUnknown(err)) {
          // A deterministic BKTXT was written with the material document, so
          // probe SAP before quarantining the job. A CONFIRMED probe closes the
          // job with the number SAP actually returned; NOT_FOUND/FAILED stay
          // OUTCOME_UNKNOWN and still require a human.
          const movements = job.payload?.movements ?? [];
          const firstMovement = movements[0];
          const reference = firstMovement
            ? (firstMovement.external_reference ?? firstMovement.reference_document ?? firstMovement.movement_id)
            : (job.payload?.purchase_order?.po_id ?? job.id);

          let probe: PostingStatusResult | undefined;
          if (job.operation_type === "POST_PHYSICAL_INVENTORY_DIFF") {
            // The probe looks for material documents by header text; a physical
            // inventory document has none, so a probe could only say "not found"
            // and would mislead. An administrator checks SAP by the reference.
            probe = {
              reference: String(job.payload?.reference ?? job.id),
              found: false,
              status: "FAILED",
              error_message: "No automatic probe exists for physical inventory documents; search SAP by the reference.",
            };
          } else try {
            const probeAdapter = await AdapterFactory.getAdapterForTenant(job.tenant_id, supabase);
            if (!probeAdapter.simulated) probe = await probeAdapter.getPostingStatus(String(reference));
          } catch (probeErr) {
            probe = {
              reference: String(reference),
              found: false,
              status: "FAILED",
              error_message: (probeErr as Error).message,
            };
          }

          if (probe?.status === "CONFIRMED" && probe.erp_document_number) {
            await supabase
              .from("integration_outbox")
              .update({
                status: "COMPLETED",
                completed_at: new Date().toISOString(),
                external_document_id: probe.erp_document_number,
                last_error_details: {
                  resolved_by: "getPostingStatus",
                  reference,
                  original_error: err.message,
                },
              })
              .eq("id", job.id);
            successCount++;
            continue;
          }

          await supabase
            .from("integration_outbox")
            .update({
              status: "OUTCOME_UNKNOWN",
              last_error_code: "OUTCOME_UNKNOWN",
              last_error_details: {
                error: err.message,
                attempt: currentAttempt,
                note: "Not retried automatically: a duplicate post would create a second document.",
                probe,
                timestamp: new Date().toISOString(),
              },
            })
            .eq("id", job.id);
          unknownCount++;
          continue;
        }

        // ---- "SAP rejected this / configuration is wrong" -----------------
        if (isNonRetryable(err) || currentAttempt >= maxAttempts) {
          await supabase
            .from("integration_outbox")
            .update({
              status: "DEAD_LETTER",
              last_error_code: isNonRetryable(err) ? "NON_RETRYABLE" : "EXCEEDED_MAX_ATTEMPTS",
              last_error_details: { error: err.message, attempt: currentAttempt },
            })
            .eq("id", job.id);
          deadLetterCount++;
          continue;
        }

        // ---- Transient failure: back off --------------------------------
        const baseDelaySec = Math.pow(2, currentAttempt) * 15;
        const jitterSec = Math.floor(Math.random() * 10);
        const nextAttempt = new Date(Date.now() + (baseDelaySec + jitterSec) * 1000).toISOString();

        await supabase
          .from("integration_outbox")
          .update({
            status: "RETRYING",
            next_attempt_at: nextAttempt,
            last_error_code: "TRANSIENT_FAILURE",
            last_error_details: { error: err.message, attempt: currentAttempt },
          })
          .eq("id", job.id);
        failedCount++;
      }
    }

    return new Response(
      JSON.stringify({
        status: "success",
        worker_id: workerId,
        considered: candidates?.length || 0,
        skipped_already_claimed: skippedCount,
        succeeded: successCount,
        retrying: failedCount,
        dead_lettered: deadLetterCount,
        outcome_unknown: unknownCount,
        held_for_review: heldCount,
        cancelled_write_not_allowed: cancelledCount,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 },
    );
  } catch (err) {
    console.error("[posting-worker] Fatal error:", err);
    return new Response(
      JSON.stringify({ status: "error", message: (err as Error).message }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 },
    );
  }
});
