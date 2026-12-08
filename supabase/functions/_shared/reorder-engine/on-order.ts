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
//   1. its goods receipt has arrived: status 'completed' (matched to the PO),
//      or a goods receipt for the same store and material posted after the
//      requisition was raised; or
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

/**
 * @param receiptTimes posting times (ms) of goods receipts for this store and material
 */
export function computeOnOrder(
  rows: OpenRequisition[],
  receiptTimes: number[],
  now: number,
  leadTimeDays: number,
  reviewPeriodDays: number,
): OnOrderResult {
  const windowMs = (Math.max(0, leadTimeDays) + Math.max(0, reviewPeriodDays)) * 86_400_000;
  const out: OnOrderResult = { qty: 0, counted: 0, received: 0, expired: 0 };
  for (const r of rows) {
    if (!(ON_ORDER_STATUSES as readonly string[]).includes(r.status)) continue;
    const start = requisitionClock(r);
    if (start == null) continue;
    if (receiptTimes.some((t) => t >= start)) { out.received++; continue; }
    if (now - start > windowMs) { out.expired++; continue; }
    const q = Number(r.qty_rounded ?? 0);
    if (!Number.isFinite(q) || q <= 0) continue;
    out.qty += q;
    out.counted++;
  }
  return out;
}
