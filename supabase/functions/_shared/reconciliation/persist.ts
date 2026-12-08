// /supabase/functions/_shared/reconciliation/persist.ts
// Writes a batch of SAP-vs-SmartStock comparisons for one location:
//   - one inventory_reconciliations row per material,
//   - one open SAP_VARIANCE case per material with unexplained variance
//     (an existing open case is updated, never duplicated),
//   - inventory_position.reconciliation_status / last_reconciliation_at.
//
// The caller must already have verified that tenantId and locationId belong
// to the caller; this module uses the service-role client it is given.

import { classifyVariance, type ReconciliationOutcome } from "./classify.ts";
import { checkpointWatermarks, getPosCutoff, pendingScraps, unpostedPosNet } from "./unposted.ts";
import type { IERPAdapter } from "../erp-adapter/types.ts";

export interface ReconciliationLine {
  materialId: string;
  sku: string;
  productName?: string | null;
  /** SmartStock estimated on-hand. */
  expectedQty: number;
  /** SAP unrestricted-use stock. */
  sapQty: number;
  unitPrice?: number | null;
}

export interface PersistOptions {
  tenantId: string;
  locationId: string;
  /** SAP plant code (WERKS) of the location; used to find unposted scraps. */
  plantCode: string | null;
  source: string;
  lines: ReconciliationLine[];
  /**
   * Used to read SAP's last POS posting once for this run. Without it SAP is
   * not read: the stored cutoff (or the SAP checkpoint) is used and the
   * explanation says so.
   */
  adapter?: Pick<IERPAdapter, "fetchLatestPosPosting"> | null;
}

export interface PersistedLine extends ReconciliationOutcome {
  material_id: string;
  sku: string;
  expected_qty: number;
  sap_qty: number;
  pending_scrap_qty: number;
  /** Net POS units (sales − returns) recorded after SAP's last POS posting. Optional: the preview path does not look them up. */
  pos_unposted_net_qty?: number;
  /** POS sales units recorded after SAP's last POS posting. */
  pos_unposted_sales_qty?: number;
  /** POS return units (returns and sale reversals) recorded after SAP's last POS posting. */
  pending_return_qty?: number;
  /** Units SmartStock still shows as in transit. Information only: never counted as explained. */
  in_transit_qty?: number;
  operational_case_id: string | null;
}

export interface PersistSummary {
  reconciled: number;
  matched: number;
  explained: number;
  unexplained: number;
  cases_opened: number;
  cases_updated: number;
  lines: PersistedLine[];
}

const OPEN_CASE_STATUSES = ["OPEN", "ASSIGNED", "IN_PROGRESS", "AWAITING_APPROVAL"];
const CHUNK = 200;

function chunks<T>(items: T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// deno-lint-ignore no-explicit-any
type Db = any;

export async function persistReconciliations(db: Db, opts: PersistOptions): Promise<PersistSummary> {
  const { tenantId, locationId, plantCode, source } = opts;
  const lines = opts.lines.filter((l) => l.materialId);
  const now = new Date();
  const nowIso = now.toISOString();
  const summary: PersistSummary = {
    reconciled: 0, matched: 0, explained: 0, unexplained: 0, cases_opened: 0, cases_updated: 0, lines: [],
  };
  if (lines.length === 0) return summary;

  // 1. Unposted scraps at this plant, by SKU.
  const pendingBySku = plantCode
    ? await pendingScraps(db, plantCode, lines.map((l) => l.sku))
    : new Map<string, number>();

  // 1b. POS timing. SmartStock applied every sale and return as it happened; SAP
  //     only knows those posted by its POS interface, up to its last POS posting.
  //     The net movement after that cutoff is in SmartStock's figure but not in
  //     SAP's. When SAP has no POS postings the SAP checkpoint of each position
  //     is the cutoff instead. Stock in transit is read for information only.
  const materialIds = lines.map((l) => l.materialId);
  const cutoff = await getPosCutoff(db, opts.adapter ?? null, tenantId, locationId, plantCode);
  const from = cutoff.source === "SAP" && cutoff.cutoff
    ? cutoff.cutoff
    : await checkpointWatermarks(db, tenantId, locationId, materialIds);
  const posByMaterial = await unpostedPosNet(db, tenantId, locationId, materialIds, from);

  const inTransitByMaterial = new Map<string, number>();
  for (const ids of chunks(materialIds)) {
    const { data, error } = await db
      .from("inventory_position")
      .select("material_id, in_transit_qty")
      .eq("tenant_id", tenantId)
      .eq("location_id", locationId)
      .in("material_id", ids);
    if (error) throw new Error(`inventory_position read failed: ${error.message}`);
    for (const p of data ?? []) {
      const transit = Number(p.in_transit_qty ?? 0);
      if (transit > 0) inTransitByMaterial.set(p.material_id, transit);
    }
  }

  // 2. Classify.
  const classified = lines.map((l) => {
    const pending = pendingBySku.get(l.sku) ?? 0;
    const pos = posByMaterial.get(l.materialId) ?? { sales: 0, returns: 0, net: 0 };
    const inTransit = inTransitByMaterial.get(l.materialId) ?? 0;
    return {
      line: l,
      pending,
      pos,
      inTransit,
      outcome: classifyVariance({
        expectedQty: l.expectedQty,
        sapQty: l.sapQty,
        pendingUnpostedDecrease: pending,
        unpostedPosNet: pos.net,
        unitPrice: l.unitPrice ?? null,
      }),
    };
  });

  // 3. Open SAP_VARIANCE cases for these materials (dedupe).
  const unexplained = classified.filter((c) => c.outcome.status === "UNEXPLAINED_VARIANCE");
  const openCaseByMaterial = new Map<string, string>();
  for (const ids of chunks(unexplained.map((c) => c.line.materialId))) {
    const { data, error } = await db
      .from("operational_cases")
      .select("id, material_id")
      .eq("tenant_id", tenantId)
      .eq("location_id", locationId)
      .eq("case_type", "SAP_VARIANCE")
      .in("status", OPEN_CASE_STATUSES)
      .in("material_id", ids);
    if (error) throw new Error(`operational_cases read failed: ${error.message}`);
    for (const row of data ?? []) openCaseByMaterial.set(row.material_id, row.id);
  }

  const caseFields = (c: (typeof classified)[number]) => {
    const o = c.outcome;
    return {
      severity: o.severity,
      sku: c.line.sku,
      financial_exposure: o.financialExposure,
      recommended_action: {
        action: "CYCLE_COUNT_REQUIRED",
        reason:
          `SAP shows ${c.line.sapQty} units, SmartStock expects ${c.line.expectedQty}. ` +
          `${o.unexplainedVariance > 0 ? "+" : ""}${o.unexplainedVariance} units are not explained by unposted scraps or POS sales and returns SAP has not received yet.`,
        sap_quantity: c.line.sapQty,
        expected_quantity: c.line.expectedQty,
        explained_units: o.explainedVariance,
        unexplained_units: o.unexplainedVariance,
        // Applied by count-approval-handler: brings SmartStock to the SAP figure.
        variance_delta: o.unexplainedVariance,
        unit_price: c.line.unitPrice ?? null,
        product_name: c.line.productName ?? null,
        source,
        reconciled_at: nowIso,
      },
    };
  };

  const caseIdByMaterial = new Map<string, string>();
  const toInsert = [];
  for (const c of unexplained) {
    const existing = openCaseByMaterial.get(c.line.materialId);
    if (existing) {
      const { error } = await db
        .from("operational_cases")
        .update({ ...caseFields(c), updated_at: nowIso })
        .eq("id", existing)
        .eq("tenant_id", tenantId);
      if (error) throw new Error(`operational_cases update failed: ${error.message}`);
      caseIdByMaterial.set(c.line.materialId, existing);
      summary.cases_updated++;
    } else {
      const hours = c.outcome.severity === "CRITICAL" || c.outcome.severity === "HIGH" ? 24 : 72;
      toInsert.push({
        tenant_id: tenantId,
        case_type: "SAP_VARIANCE",
        status: "OPEN",
        location_id: locationId,
        material_id: c.line.materialId,
        assigned_role: "store_manager",
        detected_at: nowIso,
        due_at: new Date(now.getTime() + hours * 3600_000).toISOString(),
        ...caseFields(c),
      });
    }
  }
  for (const batch of chunks(toInsert)) {
    const { data, error } = await db.from("operational_cases").insert(batch).select("id, material_id");
    if (error) throw new Error(`operational_cases insert failed: ${error.message}`);
    for (const row of data ?? []) caseIdByMaterial.set(row.material_id, row.id);
    summary.cases_opened += data?.length ?? 0;
  }

  // 4. Reconciliation records.
  const records = classified.map((c) => ({
    tenant_id: tenantId,
    location_id: locationId,
    material_id: c.line.materialId,
    sku: c.line.sku,
    expected_qty: c.line.expectedQty,
    sap_qty: c.line.sapQty,
    total_variance: c.outcome.totalVariance,
    explained_variance: c.outcome.explainedVariance,
    unexplained_variance: c.outcome.unexplainedVariance,
    status: c.outcome.status,
    explanation: {
      source,
      sap_plant: plantCode,
      pending_scrap_qty: c.pending,
      pos_unposted_net_qty: c.pos.net,
      pos_unposted_sales_qty: c.pos.sales,
      pending_return_qty: c.pos.returns,
      // Information only: in-transit stock is in neither figure, so it explains nothing.
      in_transit_qty: c.inTransit,
      explained_by: c.outcome.explainedParts,
      pos_cutoff: cutoff.cutoff,
      pos_cutoff_source: cutoff.source,
      pos_cutoff_note: cutoff.note,
      pos_cutoff_stale: cutoff.stale,
      unit_price: c.line.unitPrice ?? null,
      financial_exposure: c.outcome.financialExposure,
      product_name: c.line.productName ?? null,
      reconciled_at: nowIso,
    },
    operational_case_id: caseIdByMaterial.get(c.line.materialId) ?? null,
  }));
  for (const batch of chunks(records, 500)) {
    const { error } = await db.from("inventory_reconciliations").insert(batch);
    if (error) throw new Error(`inventory_reconciliations insert failed: ${error.message}`);
  }

  // 5. Position status, grouped by status to keep the number of writes small.
  const idsByStatus = new Map<string, string[]>();
  for (const c of classified) {
    const list = idsByStatus.get(c.outcome.status) ?? [];
    list.push(c.line.materialId);
    idsByStatus.set(c.outcome.status, list);
  }
  for (const [status, ids] of idsByStatus) {
    for (const batch of chunks(ids)) {
      const { error } = await db
        .from("inventory_position")
        .update({ reconciliation_status: status, last_reconciliation_at: nowIso })
        .eq("tenant_id", tenantId)
        .eq("location_id", locationId)
        .in("material_id", batch);
      if (error) console.error("[reconciliation] inventory_position status update failed:", error.message);
    }
  }

  for (const c of classified) {
    summary.reconciled++;
    if (c.outcome.status === "MATCHED") summary.matched++;
    else if (c.outcome.status === "EXPLAINED_VARIANCE") summary.explained++;
    else summary.unexplained++;
    summary.lines.push({
      ...c.outcome,
      material_id: c.line.materialId,
      sku: c.line.sku,
      expected_qty: c.line.expectedQty,
      sap_qty: c.line.sapQty,
      pending_scrap_qty: c.pending,
      pos_unposted_net_qty: c.pos.net,
      pos_unposted_sales_qty: c.pos.sales,
      pending_return_qty: c.pos.returns,
      in_transit_qty: c.inTransit,
      operational_case_id: caseIdByMaterial.get(c.line.materialId) ?? null,
    });
  }
  return summary;
}
