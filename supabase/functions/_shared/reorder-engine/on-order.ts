// /supabase/functions/_shared/reorder-engine/on-order.ts
// Quantity "on order" for one store x material: what has been recommended or
// ordered but has not arrived yet, so the same need is not recommended twice.
//
// Counts requisitions in these statuses:
//   staged, manager_review   recommended, waiting for approval
//   approved                 approved, waiting to be raised or sent
//   raised_in_sap            raised by hand in SAP (level 1)
//   submitted_to_erp, erp_accepted   created in SAP by SmartStock (level 2)
//
// A requisition stops counting when
//   1. its goods have arrived: status 'completed' (matched to the PO), or goods
//      receipts for the same store and material posted after it was raised
//      cover its quantity (a partial delivery leaves the rest on order); or
//   2. lead time + review period have passed since it was raised with no
//      receipt. After that the order is late or lost, and the need must show
//      again so a person looks at it.
// The clock starts at raised_at (level 1), else submitted_at (level 2), else
// approved_at, else created_at.

export const ON_ORDER_STATUSES = [
  "staged", "manager_review", "approved", "raised_in_sap", "submitted_to_erp", "erp_accepted",
] as const;

export interface OpenRequisition {
  qty_rounded: number | string | null;
  status: string;
  created_at: string | null;
  approved_at?: string | null;
  submitted_at?: string | null;
  raised_at?: string | null;
}

export function requisitionClock(r: OpenRequisition): number | null {
  const t = r.raised_at ?? r.submitted_at ?? r.approved_at ?? r.created_at;
  const ms = t ? Date.parse(t) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

export interface OnOrderResult {
  qty: number;
  counted: number;
  /** Requisitions left out because they were received. */
  received: number;
  /** Requisitions left out because lead time + review period passed. */
  expired: number;
}

/** A goods receipt: when it was posted and how much arrived (unknown quantity = covers the order). */
export type Receipt = number | { at: number; qty: number | null };

/**
 * Receipts are allocated oldest requisition first: each receipt reduces the
 * oldest open requisition raised before it, and any surplus the next one. A
 * partial delivery therefore leaves the undelivered remainder on order, so it
 * is not recommended a second time.
 *
 * @param receipts goods receipts for this store and material
 */
export function computeOnOrder(
  rows: OpenRequisition[],
  receipts: Receipt[],
  now: number,
  leadTimeDays: number,
  reviewPeriodDays: number,
): OnOrderResult {
  const windowMs = (Math.max(0, leadTimeDays) + Math.max(0, reviewPeriodDays)) * 86_400_000;
  const out: OnOrderResult = { qty: 0, counted: 0, received: 0, expired: 0 };
  const open = rows
    .filter((r) => (ON_ORDER_STATUSES as readonly string[]).includes(r.status))
    .map((r) => ({ start: requisitionClock(r), remaining: Number(r.qty_rounded ?? 0) }))
    .filter((r): r is { start: number; remaining: number } => r.start != null && Number.isFinite(r.remaining) && r.remaining > 0)
    .sort((a, b) => a.start - b.start);

  const sorted = receipts
    .map((r) => (typeof r === "number" ? { at: r, qty: null } : r))
    .filter((r) => Number.isFinite(r.at))
    .sort((a, b) => a.at - b.at);
  for (const rc of sorted) {
    let left = rc.qty == null || !Number.isFinite(Number(rc.qty)) ? Infinity : Math.max(0, Number(rc.qty));
    for (const r of open) {
      if (left <= 0) break;
      if (r.start > rc.at || r.remaining <= 0) continue;
      const take = Math.min(r.remaining, left);
      r.remaining -= take;
      left -= take;
    }
  }

  for (const r of open) {
    if (r.remaining <= 1e-9) { out.received++; continue; }
    if (now - r.start > windowMs) { out.expired++; continue; }
    out.qty += r.remaining;
    out.counted++;
  }
  return out;
}
