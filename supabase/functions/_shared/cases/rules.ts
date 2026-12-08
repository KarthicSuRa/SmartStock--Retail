// /supabase/functions/_shared/cases/rules.ts
// Pure rules for the operational case engine. Every figure is derived from
// live stock, measured velocity, configured lead time and the material's
// standard price; when an input is missing the figure is null, never invented.

export type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Statuses in which a case is still being worked. */
export const ACTIVE_CASE_STATUSES = ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_APPROVAL'] as const;

/** Days of demand a replenishment should cover beyond the lead time. */
export const DEFAULT_REVIEW_DAYS = 7;

const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v));
const round2 = (v: number) => Math.round(v * 100) / 100;

export interface PlanningRow {
  store_id: string;
  material_id: string;
  sku: string | null;
  description?: string | null;
  uom?: string | null;
  available_qty: number | string | null;
  forecast_velocity_daily: number | string | null;
  safety_stock: number | string | null;
  reorder_point: number | string | null;
  lead_time_days: number | string | null;
  runout_days: number | string | null;
  unit_cost: number | string | null;
  stock_status: string | null;
  confidence_score?: number | string | null;
}

export interface CaseDraft {
  severity: Severity;
  financial_exposure: number | null;
  due_at: string;
  assigned_role: string;
  confidence: number | null;
  recommended_action: Record<string, unknown>;
}

function dueFor(severity: Severity, now: number): string {
  const hours = severity === 'CRITICAL' ? 4 : severity === 'HIGH' ? 24 : 48;
  return new Date(now + hours * HOUR_MS).toISOString();
}

/**
 * Stockout risk for one store × material, or null when the item is not at risk.
 * At risk = the planning view says CRITICAL_RISK (at/below safety stock or out
 * of a selling item) or STOCKOUT_IMMINENT (runs out within the lead time).
 *
 * Exposure is lost sales during the lead time: demand the stock on hand cannot
 * cover before a new order can arrive, at the material's standard price.
 */
export function evaluateStockout(row: PlanningRow, now = Date.now()): CaseDraft | null {
  if (row.stock_status !== 'CRITICAL_RISK' && row.stock_status !== 'STOCKOUT_IMMINENT') return null;

  const available = num(row.available_qty) ?? 0;
  const velocity = num(row.forecast_velocity_daily);
  const leadTime = num(row.lead_time_days) ?? 7;
  const safetyStock = num(row.safety_stock);
  const price = num(row.unit_cost);
  const hasVelocity = velocity != null && velocity > 0;
  const runout = hasVelocity ? available / velocity! : null;

  let severity: Severity;
  if (available <= 0 || (runout != null && runout <= 1)) severity = 'CRITICAL';
  else if (runout != null && runout <= leadTime / 2) severity = 'HIGH';
  else if (runout == null) severity = 'HIGH'; // below safety stock, demand unknown
  else severity = 'MEDIUM';

  const shortUnits = hasVelocity ? Math.max(0, velocity! * leadTime - Math.max(0, available)) : null;
  const exposure = shortUnits != null && price != null && price > 0 ? round2(shortUnits * price) : null;

  const coverDays = leadTime + DEFAULT_REVIEW_DAYS;
  const suggestedQty = hasVelocity
    ? Math.max(0, Math.ceil(velocity! * coverDays + (safetyStock ?? 0) - Math.max(0, available)))
    : null;

  return {
    severity,
    financial_exposure: exposure,
    due_at: dueFor(severity, now),
    assigned_role: 'store_manager',
    confidence: num(row.confidence_score),
    recommended_action: {
      action: severity === 'CRITICAL' ? 'EMERGENCY_REPLENISHMENT_OR_STO' : 'REPLENISH',
      stock_status: row.stock_status,
      available_qty: available,
      velocity_daily: velocity,
      runout_days: runout != null ? round2(runout) : null,
      lead_time_days: leadTime,
      safety_stock: safetyStock,
      // Units the shelf will be short before an order placed now arrives.
      lost_sales_units: shortUnits != null ? round2(shortUnits) : null,
      unit_price: price,
      suggested_order_qty: suggestedQty,
      suggested_order_basis: suggestedQty != null
        ? `velocity × (lead time ${leadTime}d + review ${DEFAULT_REVIEW_DAYS}d) + safety stock − available`
        : 'No measured sales velocity; quantity left to the planner',
    },
  };
}

export interface BatchRow {
  id: string;
  batch_number: string;
  expiry_date: string; // YYYY-MM-DD
  remaining_qty: number | string;
}

/** Whole days from today (UTC) to the expiry date; 0 = expires today. */
export function daysUntil(expiryDate: string, now = Date.now()): number {
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const [y, m, d] = expiryDate.slice(0, 10).split('-').map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - today) / DAY_MS);
}

/**
 * Expiry risk for one store × material across its batches. Batches are sold
 * first-expiry-first-out: each batch gets the demand left after the earlier
 * batches, up to its own expiry. Units that will not sell in time are at risk.
 * Without a measured velocity every unit of an expiring batch is at risk.
 */
export function evaluateExpiry(
  batches: BatchRow[],
  ctx: { velocity: number | null; unitCost: number | null; horizonDays: number },
  now = Date.now(),
): CaseDraft | null {
  const sorted = [...batches]
    .filter((b) => Number(b.remaining_qty) > 0)
    .sort((a, b) => a.expiry_date.localeCompare(b.expiry_date));
  const velocity = ctx.velocity != null && ctx.velocity > 0 ? ctx.velocity : null;

  let soldBefore = 0; // units consumed by earlier-expiring batches
  let atRisk = 0;
  let earliestDays: number | null = null;
  const detail: Array<Record<string, unknown>> = [];
  for (const b of sorted) {
    const qty = Number(b.remaining_qty);
    const days = daysUntil(b.expiry_date, now);
    // Demand available to this batch: sales up to its expiry, after earlier batches.
    const sellable = velocity != null ? Math.max(0, velocity * Math.max(0, days) - soldBefore) : 0;
    const sells = Math.min(qty, sellable);
    soldBefore += sells;
    if (days > ctx.horizonDays) continue;
    const risk = qty - sells;
    if (risk <= 0) continue;
    atRisk += risk;
    earliestDays = earliestDays == null ? days : Math.min(earliestDays, days);
    detail.push({ batch_id: b.id, batch_number: b.batch_number, expiry_date: b.expiry_date, days_left: days, remaining_qty: qty, at_risk_qty: round2(risk) });
  }
  if (atRisk <= 0 || earliestDays == null) return null;

  const severity: Severity = earliestDays <= 1 ? 'CRITICAL' : earliestDays <= 3 ? 'HIGH' : 'MEDIUM';
  return {
    severity,
    financial_exposure: ctx.unitCost != null && ctx.unitCost > 0 ? round2(atRisk * ctx.unitCost) : null,
    due_at: dueFor(severity, now),
    assigned_role: 'floor_staff',
    confidence: null,
    recommended_action: {
      action: 'MARKDOWN_TRANSFER_OR_DONATE',
      at_risk_qty: round2(atRisk),
      velocity_daily: velocity,
      unit_price: ctx.unitCost,
      earliest_days_left: earliestDays,
      basis: velocity != null
        ? 'Units in batches expiring within the horizon that FEFO sales at current velocity will not clear'
        : 'No measured sales velocity: every unit in an expiring batch is counted at risk',
      batches: detail,
    },
  };
}
