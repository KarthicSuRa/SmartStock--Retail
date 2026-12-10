// Pure planning step of erp-opening-stock: turns SAP stock rows into the list of
// opening figures to load. No I/O, so it is tested without SAP or a database.
//
// Matching mirrors erp-reconciliation: SAP pads numeric material numbers with
// leading zeros, so both sides are compared through normalizeMaterialNumber.

import type { StockBaseline } from "../_shared/erp-adapter/types.ts"
import { normalizeMaterialNumber } from "../_shared/reconciliation/classify.ts"

/** The part of a material_master row planning needs. */
export interface MaterialRef {
  id: string
  sku: string | null
  erp_material_number: string | null
  base_uom: string | null
}

export interface OpeningLine {
  material_id: string
  /** The SAP material number(s) the figure was summed from, for the ledger's raw payload. */
  sap_materials: string[]
  /** Unrestricted-use stock summed over the plant's storage locations, in the material's base unit. */
  quantity: number
  uom: string
}

export interface OpeningPlan {
  /** Untracked items with stock in SAP: an opening event is due for each. */
  open: OpeningLine[]
  /** Mapped items SmartStock already tracks at this store. Never touched. */
  already_tracked: number
  /** Distinct SAP materials that match nothing in material_master (every SAP row of them, any stock type). */
  unmapped: Array<{ sap_material: string; sap_qty: number }>
  /** Mapped, untracked items whose SAP unrestricted stock is zero or negative: nothing to load. */
  zero_in_sap: number
}

/** Material lookup keyed like reconciliation does: ERP material number first, then SKU. */
export function indexMaterials(materials: MaterialRef[]): (sapMaterial: string) => MaterialRef | null {
  const byErpNumber = new Map<string, MaterialRef>()
  const bySku = new Map<string, MaterialRef>()
  for (const m of materials) {
    if (m.erp_material_number) byErpNumber.set(normalizeMaterialNumber(m.erp_material_number), m)
    if (m.sku) bySku.set(normalizeMaterialNumber(m.sku), m)
  }
  return (sapMaterial) => {
    const key = normalizeMaterialNumber(sapMaterial)
    return byErpNumber.get(key) ?? bySku.get(key) ?? null
  }
}

/**
 * @param baselines SAP stock rows for the plant (one per material / location / stock type)
 * @param lookup    maps a SAP material number to material_master, or null
 * @param tracked   material ids SmartStock already tracks at the store
 */
export function planOpeningStock(
  baselines: StockBaseline[],
  lookup: (sapMaterial: string) => MaterialRef | null,
  tracked: ReadonlySet<string>,
): OpeningPlan {
  // Only unrestricted-use stock counts. Rows that name another stock type are ignored for the figure.
  const byMaterial = new Map<string, { ref: MaterialRef; qty: number; sap: Set<string> }>()
  const unmapped = new Map<string, { sap_material: string; sap_qty: number }>()

  for (const row of baselines) {
    const isUnrestricted = row.stock_type == null || row.stock_type === "01"
    const qty = isUnrestricted ? Number(row.quantity_unrestricted ?? 0) || 0 : 0
    const ref = lookup(row.sku)
    if (!ref) {
      const key = normalizeMaterialNumber(row.sku)
      const prev = unmapped.get(key)
      unmapped.set(key, { sap_material: prev?.sap_material ?? row.sku, sap_qty: (prev?.sap_qty ?? 0) + qty })
      continue
    }
    const entry = byMaterial.get(ref.id) ?? { ref, qty: 0, sap: new Set<string>() }
    entry.qty += qty
    entry.sap.add(row.sku)
    byMaterial.set(ref.id, entry)
  }

  const plan: OpeningPlan = { open: [], already_tracked: 0, unmapped: Array.from(unmapped.values()), zero_in_sap: 0 }
  for (const [materialId, entry] of byMaterial) {
    if (tracked.has(materialId)) {
      plan.already_tracked++
    } else if (!(entry.qty > 0)) {
      plan.zero_in_sap++
    } else {
      plan.open.push({
        material_id: materialId,
        sap_materials: Array.from(entry.sap).sort(),
        quantity: entry.qty,
        uom: entry.ref.base_uom ?? "PC",
      })
    }
  }
  return plan
}
