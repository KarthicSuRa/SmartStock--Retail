// /supabase/functions/_shared/demand/sales-history.ts
// Demand history for planning (velocity, forecasting, forecast evaluation).
//
// Source of truth: the canonical event ledger (inventory_events), which is
// where POS, PWA and SAP events land. The legacy inventory_movements table is
// deprecated (migration 0400) and no longer receives POS sales, so reading it
// would report zero demand for every item sold through a register.
//
// Days are calendar days in the store's own time zone (stores.timezone, UTC
// when unset). `since`/`until` are day labels: their UTC date names a local day.
//
// Net demand per day = SALE − SALE_REVERSAL − RETURN units. A reversal or
// return on a day with fewer sales is taken off the most recent earlier days.
// Duplicate, invalid and quarantined events are excluded.
//
// Sales from before the store's first live sale can be loaded into
// historical_daily_sales. They count as demand and never touch stock.

import { fetchPagedRows } from "../utils/pagination.ts";

export interface DailyPoint {
  date: string;      // YYYY-MM-DD, store-local
  qty: number;       // net units sold that day (>= 0)
  stockout: boolean; // SAP reported no unrestricted stock that day
}

// deno-lint-ignore no-explicit-any
type Db = any;

const DAY_MS = 86_400_000;

export function utcDate(d: Date | string): string {
  return (typeof d === "string" ? new Date(d) : d).toISOString().slice(0, 10);
}

/** An IANA zone the runtime knows, otherwise UTC. */
export function safeTimeZone(zone: unknown): string {
  if (typeof zone !== "string" || !zone.trim()) return "UTC";
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: zone.trim() });
    return zone.trim();
  } catch {
    console.warn(`[sales-history] unknown time zone "${zone}", using UTC`);
    return "UTC";
  }
}

/** Calendar date (YYYY-MM-DD) of an instant in a time zone. */
export function localDate(instant: Date | string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(instant));
}

/** Last instant of the store's yesterday, as a day label. */
export function lastCompleteDay(timeZone: string, now: Date = new Date()): Date {
  return new Date(Date.parse(`${localDate(now, timeZone)}T00:00:00Z`) - 1);
}

export async function loadStoreTimeZone(db: Db, tenantId: string, storeId: string): Promise<string> {
  const { data, error } = await db
    .from("stores")
    .select("timezone")
    .eq("tenant_id", tenantId)
    .eq("id", storeId)
    .maybeSingle();
  if (error) throw error;
  return safeTimeZone(data?.timezone);
}

/** Every calendar day from `since` (inclusive) to `until` (inclusive). */
export function calendarDays(since: Date, until: Date): string[] {
  const out: string[] = [];
  const start = Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate());
  const end = Date.UTC(until.getUTCFullYear(), until.getUTCMonth(), until.getUTCDate());
  for (let t = start; t <= end; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/**
 * Takes each negative day off the latest earlier sales, so a late void or a
 * return lowers total demand instead of being clamped away.
 */
export function carryBackReturns(byDate: Map<string, number>): Map<string, number> {
  const dates = [...byDate.keys()].sort();
  const out = new Map(dates.map((d) => [d, byDate.get(d)!]));
  for (let i = 0; i < dates.length; i++) {
    let owed = -out.get(dates[i])!;
    if (owed <= 0) continue;
    out.set(dates[i], 0);
    for (let j = i - 1; j >= 0 && owed > 0; j--) {
      const taken = Math.min(owed, out.get(dates[j])!);
      out.set(dates[j], out.get(dates[j])! - taken);
      owed -= taken;
    }
  }
  return out;
}

/** Store-local date of the first live sale; imported history stops before it. */
async function firstLiveSaleDate(db: Db, tenantId: string, locationId: string, timeZone: string): Promise<string | null> {
  const { data, error } = await db
    .from("inventory_events")
    .select("business_timestamp")
    .eq("tenant_id", tenantId)
    .eq("location_id", locationId)
    .eq("event_type", "SALE")
    .not("sequence_status", "in", "(DUPLICATE,INVALID)")
    .not("quarantined", "is", true)
    .order("business_timestamp", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data?.business_timestamp ? localDate(data.business_timestamp, timeZone) : null;
}

/** Net units sold per store-local day: live events plus imported history. */
export async function fetchDailySales(
  db: Db,
  q: { tenantId: string; locationId: string; materialId: string; since: Date; until?: Date; timeZone: string },
): Promise<{ byDate: Map<string, number>; truncated: boolean }> {
  const until = q.until ?? new Date();
  const fromDay = utcDate(q.since);
  const toDay = utcDate(until);
  const result = await fetchPagedRows<{ business_timestamp: string; event_type: string; quantity_delta: number }>(
    (from, to) =>
      db
        .from("inventory_events")
        .select("id, business_timestamp, event_type, quantity_delta")
        .eq("tenant_id", q.tenantId)
        .eq("location_id", q.locationId)
        .eq("material_id", q.materialId)
        .in("event_type", ["SALE", "SALE_REVERSAL", "RETURN"])
        .not("sequence_status", "in", "(DUPLICATE,INVALID)")
        .not("quarantined", "is", true)
        // A day wider on both sides covers every time zone; filtered below.
        .gte("business_timestamp", new Date(q.since.getTime() - DAY_MS).toISOString())
        .lte("business_timestamp", new Date(until.getTime() + DAY_MS).toISOString())
        .order("business_timestamp", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to),
  );
  const byDate = new Map<string, number>();
  const add = (date: string, units: number) => {
    if (date >= fromDay && date <= toDay) byDate.set(date, (byDate.get(date) ?? 0) + units);
  };
  for (const e of result.rows) {
    const units = Math.abs(Number(e.quantity_delta ?? 0));
    add(localDate(e.business_timestamp, q.timeZone), e.event_type === "SALE" ? units : -units);
  }

  const firstLive = await firstLiveSaleDate(db, q.tenantId, q.locationId, q.timeZone);
  const imported = await fetchPagedRows<{ sale_date: string; units_sold: number; units_returned: number }>(
    (from, to) =>
      db
        .from("historical_daily_sales")
        .select("sale_date, units_sold, units_returned")
        .eq("tenant_id", q.tenantId)
        .eq("store_id", q.locationId)
        .eq("material_id", q.materialId)
        .gte("sale_date", fromDay)
        .lte("sale_date", toDay)
        .order("sale_date", { ascending: true })
        .range(from, to),
  );
  for (const row of imported.rows) {
    const date = String(row.sale_date).slice(0, 10);
    if (firstLive && date >= firstLive) continue; // live events win
    add(date, Number(row.units_sold) - Number(row.units_returned ?? 0));
  }

  return { byDate: carryBackReturns(byDate), truncated: result.truncated || imported.truncated };
}

/**
 * Days on which SAP reported zero (or negative) unrestricted stock. Demand on
 * those days was censored by availability, so they are excluded from the
 * velocity average instead of being counted as "no demand".
 */
export async function fetchStockoutDays(
  db: Db,
  q: { tenantId: string; locationId: string; materialId: string; since: Date; timeZone: string },
): Promise<Set<string>> {
  const result = await fetchPagedRows<{ last_synced_at: string; qty_unrestricted: number }>((from, to) =>
    db
      .from("stock_baselines")
      .select("last_synced_at, qty_unrestricted")
      .eq("tenant_id", q.tenantId)
      .eq("store_id", q.locationId)
      .eq("material_id", q.materialId)
      .gte("last_synced_at", new Date(q.since.getTime() - DAY_MS).toISOString())
      .order("last_synced_at", { ascending: true })
      .range(from, to)
  );
  const out = new Set<string>();
  for (const r of result.rows) {
    if (Number(r.qty_unrestricted ?? 0) <= 0) out.add(localDate(r.last_synced_at, q.timeZone));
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
