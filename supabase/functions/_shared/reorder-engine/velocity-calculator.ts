// /supabase/functions/_shared/reorder-engine/velocity-calculator.ts
//
// Daily sales velocity for one store × material from the canonical event
// ledger. The maths lives in ../demand/sales-history.ts (pure, unit-tested).

import {
  buildDailyHistory,
  computeVelocity,
  fetchDailySales,
  fetchStockoutDays,
  lastCompleteDay,
  loadStoreTimeZone,
} from "../demand/sales-history.ts";

export interface VelocityInput {
  tenantId: string;
  storeId: string;
  materialId: string;
  lookbackDays: number;
  /** Kept for interface compatibility; the mean over in-stock days is used. */
  smoothingFactor?: number;
}

export interface VelocityResult {
  /** Units sold ÷ all calendar days in the window (not corrected for stockouts). */
  baseVelocityDaily: number;
  /** Units sold on in-stock days ÷ in-stock days (stockout-corrected). */
  adjustedVelocityDaily: number;
  /** Days with at least one sale. */
  dataPoints: number;
  stockoutDays: number;
  /** In-stock days the average is based on. */
  inStockDays: number;
  coefficientOfVariation: number;
  trendPct: number | null;
  /** True when the sales read hit the page limit (velocity understated). */
  truncated: boolean;
  /** First and last calendar day (store-local, YYYY-MM-DD) of the window used. */
  periodStart: string;
  periodEnd: string;
}

const DAY_MS = 86_400_000;

export class VelocityCalculator {
  // deno-lint-ignore no-explicit-any
  constructor(private supabase: any) {}

  async calculate(input: VelocityInput): Promise<VelocityResult> {
    const { tenantId, storeId, materialId } = input;
    const lookbackDays = Math.max(1, Math.floor(input.lookbackDays));

    // Complete days only: today is partial and would bias velocity down.
    const timeZone = await loadStoreTimeZone(this.supabase, tenantId, storeId);
    const until = lastCompleteDay(timeZone);
    const since = new Date(until.getTime() + 1 - lookbackDays * DAY_MS);

    const q = { tenantId, locationId: storeId, materialId, since, timeZone };
    const [{ byDate, truncated }, stockouts] = await Promise.all([
      fetchDailySales(this.supabase, { ...q, until }),
      fetchStockoutDays(this.supabase, q),
    ]);
    const history = buildDailyHistory(byDate, stockouts, since, until);
    const stats = computeVelocity(history);

    const prev = await this.getPreviousPeriodVelocity(tenantId, storeId, materialId, since, lookbackDays);
    const trendPct = prev != null && prev > 0
      ? Math.round(((stats.velocityDaily - prev) / prev) * 10000) / 100
      : null;

    return {
      baseVelocityDaily: history.length ? Math.round((stats.totalUnits / history.length) * 10000) / 10000 : 0,
      adjustedVelocityDaily: stats.velocityDaily,
      dataPoints: stats.sellingDays,
      stockoutDays: stats.stockoutDays,
      inStockDays: stats.inStockDays,
      coefficientOfVariation: stats.coefficientOfVariation,
      trendPct,
      truncated,
      periodStart: since.toISOString().slice(0, 10),
      periodEnd: until.toISOString().slice(0, 10),
    };
  }

  /** Velocity recorded for the window immediately before this one, if any. */
  private async getPreviousPeriodVelocity(
    tenantId: string,
    storeId: string,
    materialId: string,
    windowStart: Date,
    lookbackDays: number,
  ): Promise<number | null> {
    const prevEnd = new Date(windowStart.getTime() - 1).toISOString().slice(0, 10);
    const prevStart = new Date(windowStart.getTime() - lookbackDays * DAY_MS).toISOString().slice(0, 10);
    const { data } = await this.supabase
      .from('sales_velocity')
      .select('adjusted_velocity_daily')
      .eq('tenant_id', tenantId)
      .eq('store_id', storeId)
      .eq('material_id', materialId)
      .gte('period_end', prevStart)
      .lte('period_end', prevEnd)
      .order('calculated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    return data?.adjusted_velocity_daily != null ? Number(data.adjusted_velocity_daily) : null;
  }
}
