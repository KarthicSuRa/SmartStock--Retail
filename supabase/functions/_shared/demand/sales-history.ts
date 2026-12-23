// /supabase/functions/_shared/demand/sales-history.ts
// Demand history for planning (velocity, forecasting, forecast evaluation).
//
// Source of truth: the canonical event ledger (inventory_events), which is
// where POS, PWA and SAP events land. The legacy inventory_movements table is
// deprecated (migration 0400) and no longer receives POS sales, so reading it
// would report zero demand for every item sold through a register.
//
// Net demand per day = SALE units − SALE_REVERSAL units. Customer RETURNs are
// not negative demand (the original sale was real demand) and are ignored.
// Duplicate, invalid and quarantined events are excluded.

import { fetchPagedRows } from "../utils/pagination.ts";

export interface DailyPoint {
  date: string;      // YYYY-MM-DD (UTC)
  qty: number;       // net units sold that day (>= 0)
  stockout: boolean; // SAP reported no unrestricted stock that day
}

// deno-lint-ignore no-explicit-any
type Db = any;

const DAY_MS = 86_400_000;

export function utcDate(d: Date | string): string {
  return (typeof d === "string" ? new Date(d) : d).toISOString().slice(0, 10);
}

/** Every calendar day from `since` (inclusive) to `until` (inclusive), UTC. */
export function calendarDays(since: Date, until: Date): string[] {
  const out: string[] = [];
  const start = Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate());
  const end = Date.UTC(until.getUTCFullYear(), until.getUTCMonth(), until.getUTCDate());
  for (let t = start; t <= end; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/** Net units sold per UTC day from inventory_events. */
export async function fetchDailySales(
  db: Db,
  q: { tenantId: string; locationId: string; materialId: string; since: Date; until?: Date },
): Promise<{ byDate: Map<string, number>; truncated: boolean }> {
  const until = q.until ?? new Date();
  const result = await fetchPagedRows<{ business_timestamp: string; event_type: string; quantity_delta: number }>(
    (from, to) =>
      db
        .from("inventory_events")
        .select("id, business_timestamp, event_type, quantity_delta")
        .eq("tenant_id", q.tenantId)
        .eq("location_id", q.locationId)
        .eq("material_id", q.materialId)
        .in("event_type", ["SALE", "SALE_REVERSAL"])
        .not("sequence_status", "in", "(DUPLICATE,INVALID)")
        .not("quarantined", "is", true)
        .gte("business_timestamp", q.since.toISOString())
        .lte("business_timestamp", until.toISOString())
        .order("business_timestamp", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to),
  );
  const byDate = new Map<string, number>();
  for (const e of result.rows) {
    const date = utcDate(e.business_timestamp);
    const units = Math.abs(Number(e.quantity_delta ?? 0));
    byDate.set(date, (byDate.get(date) ?? 0) + (e.event_type === "SALE" ? units : -units));
  }
  for (const [d, v] of byDate) byDate.set(d, Math.max(0, v));
  return { byDate, truncated: result.truncated };
}

/**
 * Days on which SAP reported zero (or negative) unrestricted stock. Demand on
 * those days was censored by availability, so they are excluded from the
 * velocity average instead of being counted as "no demand".
 */
export async function fetchStockoutDays(
  db: Db,
  q: { tenantId: string; locationId: string; materialId: string; since: Date },
): Promise<Set<string>> {
  const result = await fetchPagedRows<{ last_synced_at: string; qty_unrestricted: number }>((from, to) =>
    db
      .from("stock_baselines")
      .select("last_synced_at, qty_unrestricted")
      .eq("tenant_id", q.tenantId)
      .eq("store_id", q.locationId)
      .eq("material_id", q.materialId)
      .gte("last_synced_at", q.since.toISOString())
      .order("last_synced_at", { ascending: true })
      .range(from, to)
  );
  const out = new Set<string>();
  for (const r of result.rows) {
    if (Number(r.qty_unrestricted ?? 0) <= 0) out.add(utcDate(r.last_synced_at));
  }
  return out;
}

/** Calendar-complete history: days without sales are 0, not missing. */
export function buildDailyHistory(
  byDate: Map<string, number>,
  stockoutDays: Set<string>,
  since: Date,
  until: Date,
): DailyPoint[] {
  return calendarDays(since, until).map((date) => ({
    date,
    qty: byDate.get(date) ?? 0,
    stockout: stockoutDays.has(date),
  }));
}

export interface VelocityStats {
  /** Mean units per in-stock day. */
  velocityDaily: number;
  /** Days that count towards the average (in stock). */
  inStockDays: number;
  /** Days with at least one sale. */
  sellingDays: number;
  stockoutDays: number;
  totalUnits: number;
  /** σ/μ of daily demand over in-stock days (0 when μ = 0). */
  coefficientOfVariation: number;
}

/**
 * Velocity = units sold on in-stock days ÷ number of in-stock days.
 *
 * Zero-sales days while in stock are real zero demand and stay in the
 * denominator; stockout days are excluded because demand was not observable.
 * (Dividing by selling days only, as before, turned one sale in 14 days into
 * a velocity of 1/day.)
 */
export function computeVelocity(history: DailyPoint[]): VelocityStats {
  const inStock = history.filter((d) => !d.stockout);
  const totalUnits = inStock.reduce((s, d) => s + d.qty, 0);
  const n = inStock.length;
  const mean = n > 0 ? totalUnits / n : 0;
  const variance = n > 1 ? inStock.reduce((s, d) => s + (d.qty - mean) ** 2, 0) / (n - 1) : 0;
  const cv = mean > 0 ? Math.sqrt(variance) / mean : 0;
  return {
    velocityDaily: round4(mean),
    inStockDays: n,
    sellingDays: inStock.filter((d) => d.qty > 0).length,
    stockoutDays: history.length - n,
    totalUnits: round4(totalUnits),
    coefficientOfVariation: round4(cv),
  };
}

const round4 = (x: number) => Math.round(x * 10000) / 10000;
