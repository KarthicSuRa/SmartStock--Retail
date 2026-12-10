// /supabase/functions/_shared/reconciliation/count-posting.ts
// Decides how a floor count is posted to SAP so that SAP is right afterwards
// (docs/DECISIONS.md, decision 1). Used by posting-worker for
// POST_PHYSICAL_INVENTORY_DIFF jobs.
//
// A floor count is a whole-store count, taken at `counted_at`. SAP at posting
// time still lacks what SmartStock already knows, so the count is first
// adjusted to what SAP will have seen:
//
//   counted_for_SAP = counted
//                   + POS timing (signed):
//                       SAP's last POS posting before the count: + net POS
//                         sales between it and the count (SAP deducts them later)
//                       SAP's last POS posting after the count: − net POS sales
//                         between the count and it (already in SAP's book)
//                       SAP receives no POS postings: 0
//                   + (scraps recorded before the count and still waiting to
//                      be posted to SAP)
//
// Without the POS term the next overnight POS posting would deduct sales that
// happened before the count a second time, or the posting would undo sales
// SAP had already recorded after the count. The PI document then goes to the
// store's sales storage location with
//
//   quantity = counted_for_SAP − SAP unrestricted stock in the plant's other
//              storage locations
//
// The posting is held for a person (never forced, never guessed) when
//   - that quantity is negative,
//   - the value of the difference |counted_for_SAP − SAP plant total| × standard
//     price is above the tenant's limit, or no price is known,
//   - SAP's last POS posting cannot be read now (a stale cutoff could double
//     count sales).
// An administrator-released posting is not held again for value.

import type { IERPAdapter } from "../erp-adapter/types.ts";
import { getPosCutoff, pendingScraps, unpostedPosNet } from "./unposted.ts";
import { QTY_TOLERANCE } from "./classify.ts";

// deno-lint-ignore no-explicit-any
type Db = any;

export type CountPostingDetailValue = string | number | boolean | null;
export type CountPostingDetails = Record<string, CountPostingDetailValue>;

export interface CountPostingJob {
  tenantId: string;
  storeId: string;
  plant: string;
  /** SAP material number (MATNR). */
  material: string;
  materialId: string;
  sku: string;
  countedQty: number;
  /** ISO timestamp the count was taken. */
  countedAt: string;
  /** An administrator has released this posting from review (release_held_posting). */
  released: boolean;
}

export interface CountPostingConfig {
  /** SAP connection's defaultStorageLocation, used when the store has no sales location flagged. */
  defaultStorageLocation: string;
  /** Hold differences worth more than this (automation_controls.limit_value). */
  limitValue: number;
}

export type CountPostingDecision =
  | { action: "post"; storageLocation: string; quantity: number; details: CountPostingDetails }
  | { action: "hold"; reasonCode: HoldReason; message: string; details: CountPostingDetails }
  /** Cannot be posted and releasing it would not change that. */
  | { action: "refuse"; message: string; details: CountPostingDetails };

export type HoldReason =
  | "NEGATIVE_TARGET_QUANTITY"
  | "VALUE_ABOVE_LIMIT"
  | "NO_PRICE"
  | "NO_POS_CUTOFF"
  | "POS_CUTOFF_STALE";

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export async function decideCountPosting(
  db: Db,
  adapter: Pick<IERPAdapter, "fetchLatestPosPosting" | "fetchUnrestrictedStockByLocation">,
  job: CountPostingJob,
  cfg: CountPostingConfig,
): Promise<CountPostingDecision> {
  // 1. Target storage location: the store's sales location, else the connection's default.
  const { data: salesRows, error: slocErr } = await db
    .from("storage_locations")
    .select("code")
    .eq("tenant_id", job.tenantId)
    .eq("plant_code", job.plant)
    .eq("is_sales_location", true);
  if (slocErr) throw new Error(`storage_locations read failed: ${slocErr.message}`);
  const sales = (salesRows ?? []) as Array<{ code: string }>;
  const targetLocation = sales.length === 1 ? String(sales[0].code) : cfg.defaultStorageLocation;
  const targetSource = sales.length === 1 ? "sales_location" : "connection_default";

  // 2. SAP unrestricted stock of the material in the plant, per location.
  const stock = await adapter.fetchUnrestrictedStockByLocation(job.plant, job.material);
  const plantTotal = round4(stock.reduce((s, r) => s + r.quantity, 0));
  const otherLocations = round4(stock.filter((r) => r.storage_location !== targetLocation).reduce((s, r) => s + r.quantity, 0));

  const base: CountPostingDetails = {
    plant: job.plant,
    material: job.material,
    sku: job.sku,
    counted: job.countedQty,
    counted_at: job.countedAt,
    target_storage_location: targetLocation,
    target_location_source: targetSource,
    other_locations_qty: otherLocations,
    sap_plant_total: plantTotal,
    limit_value: cfg.limitValue,
    released_by_admin: job.released,
  };

  // 3. What SAP has not been told yet, up to the moment of the count.
  const cutoff = await getPosCutoff(db, adapter, job.tenantId, job.storeId, job.plant);
  base.pos_cutoff = cutoff.cutoff;
  base.pos_cutoff_source = cutoff.source;
  base.pos_cutoff_note = cutoff.note;
  if (cutoff.stale) {
    return {
      action: "hold", reasonCode: "POS_CUTOFF_STALE", details: base,
      message: `SAP's last POS posting could not be read now, so the sales SAP has not received cannot be told apart reliably. ${cutoff.note ?? ""}`.trim(),
    };
  }
  // POS timing, signed, relative to the moment of the count:
  //   * SAP's last POS posting is before the count: sales and returns between
  //     it and the count will still be posted to SAP by the POS interface, so
  //     they are added (otherwise SAP deducts them a second time).
  //   * SAP's last POS posting is after the count: sales and returns between
  //     the count and it are already in SAP's book, so they are subtracted
  //     (otherwise the posting would undo them).
  //   * SAP receives no POS postings for this plant: nothing will be deducted
  //     later, so the count is posted as counted.
  let pos = { sales: 0, returns: 0, net: 0 };
  let posDirection: "pending_before_count" | "posted_after_count" | "sap_not_fed_by_pos" = "sap_not_fed_by_pos";
  if (cutoff.source === "SAP" && cutoff.cutoff) {
    const cutoffMs = Date.parse(cutoff.cutoff);
    const countMs = Date.parse(job.countedAt);
    if (cutoffMs <= countMs) {
      pos = (await unpostedPosNet(db, job.tenantId, job.storeId, [job.materialId], cutoff.cutoff, job.countedAt)).get(job.materialId) ?? pos;
      posDirection = "pending_before_count";
    } else {
      const after = (await unpostedPosNet(db, job.tenantId, job.storeId, [job.materialId], job.countedAt, cutoff.cutoff)).get(job.materialId) ??
        { sales: 0, returns: 0, net: 0 };
      pos = { sales: after.sales, returns: after.returns, net: -after.net };
      posDirection = "posted_after_count";
    }
  }
  const scraps = (await pendingScraps(db, job.plant, [job.sku], job.countedAt)).get(job.sku) ?? 0;

  const countedForSap = round4(job.countedQty + pos.net + scraps);
  const quantity = round4(countedForSap - otherLocations);
  const difference = round4(countedForSap - plantTotal);

  const { data: material, error: priceErr } = await db
    .from("material_master")
    .select("standard_price")
    .eq("tenant_id", job.tenantId)
    .eq("id", job.materialId)
    .maybeSingle();
  if (priceErr) throw new Error(`material_master read failed: ${priceErr.message}`);
  const price = material?.standard_price == null ? null : Number(material.standard_price);
  const hasPrice = price != null && Number.isFinite(price) && price > 0;
  const value = hasPrice ? Math.round(Math.abs(difference) * price! * 100) / 100 : null;

  const details: CountPostingDetails = {
    ...base,
    pos_sales: pos.sales,
    pos_returns: pos.returns,
    pos_unposted_net: pos.net,
    pos_adjustment: posDirection,
    pending_scraps: scraps,
    counted_for_sap: countedForSap,
    target_quantity: quantity,
    difference,
    unit_price: hasPrice ? price : null,
    value,
  };

  // 4. Hold or refuse before anything is written to SAP.
  if (quantity < 0) {
    const message =
      `Posting ${countedForSap} for the store would need ${quantity} in storage location ${targetLocation}, ` +
      `because SAP holds ${otherLocations} in the plant's other storage locations. A negative quantity cannot be posted.`;
    return job.released
      ? { action: "refuse", message, details }
      : { action: "hold", reasonCode: "NEGATIVE_TARGET_QUANTITY", message, details };
  }
  if (!job.released && Math.abs(difference) > QTY_TOLERANCE) {
    if (!hasPrice) {
      return {
        action: "hold", reasonCode: "NO_PRICE", details,
        message: `The difference of ${difference} units cannot be valued: the item has no standard price.`,
      };
    }
    if (value! > cfg.limitValue) {
      return {
        action: "hold", reasonCode: "VALUE_ABOVE_LIMIT", details,
        message: `The difference of ${difference} units is worth ${value}, above the limit of ${cfg.limitValue}.`,
      };
    }
  }
  return { action: "post", storageLocation: targetLocation, quantity, details };
}
