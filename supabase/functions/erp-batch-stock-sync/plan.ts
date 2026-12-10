// Pure planning step of erp-batch-stock-sync: joins SAP batch stock with SAP batch
// expiry. No I/O, so it is tested without SAP or a database.

import type { BatchExpiry, BatchStockRow } from "../_shared/erp-adapter/types.ts"
import { parseSapDate } from "../_shared/batches/sap-date.ts"

/** A SAP batch with sellable (unrestricted) stock and a known expiry: a candidate for a new inventory_batches row. */
export interface BatchCandidate {
  sku: string
  batch_number: string
  /** Unrestricted-use quantity summed over the plant's storage locations. */
  quantity: number
  uom?: string
  expiry_date: string
  manufacture_date: string | null
}

export interface BatchPlan {
  candidates: BatchCandidate[]
  /** Every (material, batch) SAP holds in any stock type, quantity above zero. Used to decide what SAP no longer holds. */
  held: Array<{ sku: string; batch_number: string }>
  /** SAP batches with unrestricted stock for which SAP has no usable expiry date. Counted, never invented. */
  no_expiry: number
}

const keyOf = (sku: string, batch: string) => `${sku}\u0000${batch}`

export function planBatchSync(stock: BatchStockRow[], expiries: BatchExpiry[]): BatchPlan {
  const heldKeys = new Map<string, { sku: string; batch_number: string }>()
  const unrestricted = new Map<string, { sku: string; batch_number: string; quantity: number; uom?: string }>()

  for (const row of stock) {
    if (!(row.quantity > 0)) continue
    const key = keyOf(row.sku, row.batch_number)
    heldKeys.set(key, { sku: row.sku, batch_number: row.batch_number })
    if (row.stock_type === "01") {
      const entry = unrestricted.get(key) ?? { sku: row.sku, batch_number: row.batch_number, quantity: 0, uom: row.uom }
      entry.quantity += row.quantity
      unrestricted.set(key, entry)
    }
  }

  // One batch has one expiry. A plant-level and a client-level row can both exist;
  // take the first one that carries a valid expiry.
  const expiryByKey = new Map<string, { expiry: string; manufacture: string | null }>()
  for (const e of expiries) {
    const expiry = parseSapDate(e.shelf_life_expiration_date)
    if (!expiry) continue
    const key = keyOf(e.sku, e.batch_number)
    if (!expiryByKey.has(key)) expiryByKey.set(key, { expiry, manufacture: parseSapDate(e.manufacture_date) })
  }

  const candidates: BatchCandidate[] = []
  let noExpiry = 0
  for (const [key, entry] of unrestricted) {
    const dates = expiryByKey.get(key)
    if (!dates) {
      noExpiry++
      continue
    }
    candidates.push({
      sku: entry.sku,
      batch_number: entry.batch_number,
      quantity: entry.quantity,
      uom: entry.uom,
      expiry_date: dates.expiry,
      manufacture_date: dates.manufacture,
    })
  }

  return { candidates, held: Array.from(heldKeys.values()), no_expiry: noExpiry }
}
