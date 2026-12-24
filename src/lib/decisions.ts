// Help for the two decisions a manager makes most: approving a count, and
// knowing whether an item has already been ordered.

/** A warning before approving a count difference that deserves a second look. */
export function countWarning(delta: number | null, expected: number | null, unitPrice: number | null): string | null {
  if (delta == null || delta === 0) return null;
  const units = Math.abs(delta);
  const value = unitPrice != null ? units * unitPrice : null;
  const large = units >= 10 || (value != null && value >= 50) || (units >= 5 && expected != null && units >= Math.abs(expected) / 4);
  if (!large) return null;
  const worth = value != null ? ` (about €${Math.round(value)})` : '';
  return `Large difference: ${Math.round(units * 1000) / 1000} units${worth}. Have it counted again before approving, unless you know why.`;
}

export interface OpenOrder { qty_rounded: number | null; qty_requested: number | null; uom: string | null; status: string }

const ORDER_STATE: Record<string, string> = {
  staged: 'waiting for approval',
  manager_review: 'waiting for approval',
  approved: 'approved, not yet in SAP',
  raised_in_sap: 'raised in SAP',
  submitted_to_erp: 'sent to SAP',
  erp_accepted: 'accepted by SAP',
};
export const OPEN_ORDER_STATUSES = Object.keys(ORDER_STATE);

export function orderLine(o: OpenOrder): string {
  return `${Number(o.qty_rounded ?? o.qty_requested ?? 0)} ${o.uom ?? ''} ${ORDER_STATE[o.status] ?? o.status}`.replace(/\s+/g, ' ');
}
