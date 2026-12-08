// /supabase/functions/_shared/procurement/urgent-requisition.ts
//
// Helpers for the urgent requisition path (erp-emergency-po), under
// docs/DECISIONS.md decision 0: SmartStock writes only purchase requisitions to
// SAP, and only in purchasing level 2 ("SAP_REQUISITIONS").

import { isOutcomeUnknown, isNonRetryable } from "../erp-adapter/errors.ts";
import type { IERPAdapter } from "../erp-adapter/types.ts";

export type PurchasingMode = "RECOMMEND" | "SAP_REQUISITIONS";

/**
 * Reads purchasing_settings (migration 0910). A missing row, or a table that
 * does not exist yet, means level 1 (RECOMMEND): the safe default, nothing is
 * written to SAP.
 */
export async function resolvePurchasingMode(
  // deno-lint-ignore no-explicit-any
  db: any,
  tenantId: string,
): Promise<PurchasingMode> {
  const { data, error } = await db
    .from("purchasing_settings")
    .select("mode")
    .eq("tenant_id", tenantId)
    .maybeSingle();
  if (error || !data) return "RECOMMEND";
  return data.mode === "SAP_REQUISITIONS" ? "SAP_REQUISITIONS" : "RECOMMEND";
}

export interface UrgentRequisitionItem {
  stagedPrId: string;
  material: string;
  plant: string;
  quantity: number;
  uom: string;
  estimatedPrice?: number;
  deliveryDate?: string;
  createdBy: string;
}

export type UrgentSendOutcome =
  | { outcome: "sent"; erp_pr_number: string }
  | { outcome: "rejected"; error: string }
  | { outcome: "unknown"; error: string };

/**
 * Sends ONE requisition to SAP through the adapter's requisition method. A
 * requisition number counts only if SAP returned one. Transport failures are
 * "unknown": SAP may have created the document, so the caller must not retry
 * blindly.
 */
export async function sendUrgentRequisition(
  adapter: Pick<IERPAdapter, "postPurchaseRequisition">,
  item: UrgentRequisitionItem,
): Promise<UrgentSendOutcome> {
  try {
    const result = await adapter.postPurchaseRequisition({
      pr_id: item.stagedPrId,
      items: [{
        item_id: "00010",
        sku: item.material,
        quantity_requested: item.quantity,
        quantity_approved: item.quantity,
        uom: item.uom,
        estimated_unit_price: item.estimatedPrice,
        plant: item.plant,
      }],
      requested_delivery_date: item.deliveryDate ?? new Date().toISOString().split("T")[0],
      priority: "CRITICAL",
      execution_mode: "IMMEDIATE",
      status: "APPROVED",
      total_estimated_value: (item.estimatedPrice ?? 0) * item.quantity,
      currency: "EUR",
      created_by: item.createdBy,
      created_at: new Date().toISOString(),
    });
    if (result.success && result.erp_pr_number) {
      return { outcome: "sent", erp_pr_number: result.erp_pr_number };
    }
    return {
      outcome: "rejected",
      error: result.errors?.join("; ") || "SAP did not return a purchase requisition number.",
    };
  } catch (err) {
    if (isOutcomeUnknown(err)) return { outcome: "unknown", error: (err as Error).message };
    if (isNonRetryable(err)) return { outcome: "rejected", error: (err as Error).message };
    throw err;
  }
}
