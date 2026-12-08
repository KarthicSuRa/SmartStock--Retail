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
}

export interface PersistedLine extends ReconciliationOutcome {
  material_id: string;
  sku: string;
  expected_qty: number;
  sap_qty: number;
  pending_scrap_qty: number;
  /** POS returns SmartStock has applied since the last SAP checkpoint. Optional: the preview path does not look them up. */
  pending_return_qty?: number;
  /** Units SmartStock still shows as in transit (inventory_position.in_transit_qty). */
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

  // 1. Unposted scraps at this plant, by SKU. buffered_scraps has no tenant
  //    column; sap_plant_code is globally unique (stores.sap_plant_code).
  const pendingBySku = new Map<string, number>();
  if (plantCode) {
    const { data: scraps, error } = await db
      .from("buffered_scraps")
      .select("sku, quantity")
      .eq("sap_plant_code", plantCode)
      .in("sync_status", ["PENDING", "PROCESSING"]);
    if (error) throw new Error(`buffered_scraps read failed: ${error.message}`);
    for (const s of scraps ?? []) {
      pendingBySku.set(s.sku, (pendingBySku.get(s.sku) ?? 0) + Number(s.quantity ?? 0));
    }
  }

  // 1b. Returns not yet in SAP and stock in transit, from the live position.
  //     RETURN events recorded after the position's SAP checkpoint are in
  //     SmartStock's estimate but not in the SAP snapshot the position is
  //     anchored to. A position with no checkpoint has nothing to compare with,
  //     so no returns are counted for it.
  const returnsByMaterial = new Map<string, number>();
  const inTransitByMaterial = new Map<string, number>();
  const watermarkByMaterial = new Map<string, string>();
  const materialIds = lines.map((l) => l.materialId);
  for (const ids of chunks(materialIds)) {
    const { data, error } = await db
      .from("inventory_position")
      .select("material_id, checkpoint_watermark, in_transit_qty")
      .eq("tenant_id", tenantId)
      .eq("location_id", locationId)
      .in("material_id", ids);
    if (error) throw new Error(`inventory_position read failed: ${error.message}`);
    for (const p of data ?? []) {
      const transit = Number(p.in_transit_qty ?? 0);
      if (transit > 0) inTransitByMaterial.set(p.material_id, transit);
      if (p.checkpoint_watermark) watermarkByMaterial.set(p.material_id, String(p.checkpoint_watermark));
    }
  }
  if (watermarkByMaterial.size > 0) {
    const earliest = [...watermarkByMaterial.values()].reduce((m, w) => (Date.parse(w) < Date.parse(m) ? w : m));
    for (const ids of chunks([...watermarkByMaterial.keys()])) {
      const { data, error } = await db
        .from("inventory_events")
        .select("material_id, quantity_delta, business_timestamp, sequence_status, quarantined")
        .eq("tenant_id", tenantId)
        .eq("location_id", locationId)
        .eq("event_type", "RETURN")
        .in("material_id", ids)
        .gt("business_timestamp", earliest);
      if (error) throw new Error(`inventory_events read failed: ${error.message}`);
      for (const e of data ?? []) {
        if (e.quarantined || e.sequence_status === "INVALID" || e.sequence_status === "DUPLICATE") continue;
        const mark = watermarkByMaterial.get(e.material_id);
        if (!mark || Date.parse(e.business_timestamp) <= Date.parse(mark)) continue;
        returnsByMaterial.set(e.material_id, (returnsByMaterial.get(e.material_id) ?? 0) + Math.abs(Number(e.quantity_delta ?? 0)));
      }
    }
  }

  // 2. Classify.
  const classified = lines.map((l) => {
    const pending = pendingBySku.get(l.sku) ?? 0;
    const pendingReturns = returnsByMaterial.get(l.materialId) ?? 0;
    const inTransit = inTransitByMaterial.get(l.materialId) ?? 0;
    return {
      line: l,
      pending,
      pendingReturns,
      inTransit,
      outcome: classifyVariance({
        expectedQty: l.expectedQty,
        sapQty: l.sapQty,
        pendingUnpostedDecrease: pending,
        pendingUnpostedReturns: pendingReturns,
        inTransitQty: inTransit,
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
          `${o.unexplainedVariance > 0 ? "+" : ""}${o.unexplainedVariance} units are not explained by unposted scraps, returns or stock in transit.`,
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
      pending_return_qty: c.pendingReturns,
      in_transit_qty: c.inTransit,
      explained_by: c.outcome.explainedParts,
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
      pending_return_qty: c.pendingReturns,
      in_transit_qty: c.inTransit,
      operational_case_id: caseIdByMaterial.get(c.line.materialId) ?? null,
    });
  }
  return summary;
}
