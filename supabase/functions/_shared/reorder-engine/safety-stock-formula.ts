// /supabase/functions/_shared/reorder-engine/safety-stock-formula.ts
//
// Safety stock with both demand and lead-time variability.
//
// Previous implementation destructured `leadTimeVariabilityPct` from an input
// that declared `coefficientOfVariation`, producing NaN safety stock and NaN
// reorder points. This version uses both sources of variation explicitly and
// fails loudly on invalid inputs instead of returning a plausible NaN.

import { serviceLevelZ } from '../utils/stats.ts';

export interface SafetyStockInput {
  forecastVelocityDaily: number;
  leadTimeDays: number;
  /** Coefficient of variation of DAILY demand (σ/mean), from VelocityCalculator. */
  demandCoefficientOfVariation: number;
  /** Coefficient of variation of LEAD TIME, as a percentage (e.g. 20 = 20%). */
  leadTimeVariabilityPct: number;
  serviceLevelPct: number;
  reviewPeriodDays: number;
}

export interface SafetyStockResult {
  safetyStock: number;
  reorderPoint: number;
  leadTimeDemand: number;
  safetyStockFormula: string;
  zScore: number;
  /** Demand over lead time + review period; used for an order-up-to target. */
  coverageDemand: number;
}

export interface QuantileStockInput {
  /** One row per day of the lead time. */
  days: Array<{ p50: number; p90: number }>;
  leadTimeDays: number;
  leadTimeVariabilityPct: number;
  serviceLevelPct: number;
  reviewPeriodDays: number;
}

/** Standard normal quantile of 0.9: turns a P90 - P50 gap into a σ. */
const Z90 = 1.2815515655;

/**
 * Daily forecast errors are not independent: a sales level estimated too low is
 * too low every day. Set from simulation: it covers somewhat more than the
 * service level on steady demand and somewhat less when demand wanders.
 */
const DAILY_ERROR_CORRELATION = 0.125;

/** Variance of an n-day total, in units of one day's error variance. */
const varianceDays = (n: number) => n * (1 + Math.max(0, n - 1) * DAILY_ERROR_CORRELATION);

export class SafetyStockFormula {
  /**
   * Safety stock from daily forecast quantiles. Daily P90s must not be added
   * up (that assumes every day runs high at once). Variances add instead, with
   * the shared level error on top, and the service level and lead-time
   * variability apply as in calculate().
   */
  calculateFromQuantiles(input: QuantileStockInput): SafetyStockResult & { p50: number; p90: number; dailyDemand: number } {
    const { days, leadTimeDays, leadTimeVariabilityPct, serviceLevelPct, reviewPeriodDays } = input;
    if (!days.length) throw new Error('days must not be empty');
    if (!Number.isFinite(leadTimeDays) || leadTimeDays <= 0) {
      throw new Error('leadTimeDays must be a finite positive number');
    }
    if (days.some((d) => !Number.isFinite(d.p50) || !Number.isFinite(d.p90) || d.p50 < 0)) {
      throw new Error('forecast quantiles must be finite non-negative numbers');
    }

    const dailyDemand = days.reduce((s, d) => s + d.p50, 0) / days.length;
    const dailyVariance = days.reduce((s, d) => s + (Math.max(0, d.p90 - d.p50) / Z90) ** 2, 0) / days.length;
    const coverageDays = leadTimeDays + Math.max(0, reviewPeriodDays);
    const sigmaLeadTimeDays = leadTimeDays * (leadTimeVariabilityPct / 100);
    const zScore = this.getZScore(serviceLevelPct);
    const safetyStock = zScore * Math.sqrt(varianceDays(coverageDays) * dailyVariance + (dailyDemand * sigmaLeadTimeDays) ** 2);
    const leadTimeDemand = dailyDemand * leadTimeDays;

    return {
      dailyDemand,
      p50: Number(leadTimeDemand.toFixed(2)),
      p90: Number((leadTimeDemand + Z90 * Math.sqrt(varianceDays(leadTimeDays) * dailyVariance)).toFixed(2)),
      safetyStock: Math.ceil(safetyStock),
      reorderPoint: Math.ceil(leadTimeDemand + safetyStock),
      leadTimeDemand: Number(leadTimeDemand.toFixed(2)),
      coverageDemand: Number((dailyDemand * coverageDays).toFixed(2)),
      safetyStockFormula:
        `Quantile forecast: z=${zScore} · √(${varianceDays(coverageDays).toFixed(2)}·${dailyVariance.toFixed(3)} + ` +
        `(${dailyDemand.toFixed(3)}·${sigmaLeadTimeDays.toFixed(2)})²) = ${safetyStock.toFixed(2)}`,
      zScore,
    };
  }

  calculate(input: SafetyStockInput): SafetyStockResult {
    const {
      forecastVelocityDaily,
      leadTimeDays,
      demandCoefficientOfVariation,
      leadTimeVariabilityPct,
      serviceLevelPct,
      reviewPeriodDays,
    } = input;

    if (!Number.isFinite(forecastVelocityDaily) || forecastVelocityDaily < 0) {
      throw new Error('forecastVelocityDaily must be a finite non-negative number');
    }
    if (!Number.isFinite(leadTimeDays) || leadTimeDays <= 0) {
      throw new Error('leadTimeDays must be a finite positive number');
    }
    if (!Number.isFinite(demandCoefficientOfVariation) || demandCoefficientOfVariation < 0) {
      throw new Error('demandCoefficientOfVariation must be a finite non-negative number');
    }
    if (!Number.isFinite(leadTimeVariabilityPct) || leadTimeVariabilityPct < 0) {
      throw new Error('leadTimeVariabilityPct must be a finite non-negative number');
    }

    const zScore = this.getZScore(serviceLevelPct);
    const leadTimeDemand = forecastVelocityDaily * leadTimeDays;
    const coverageDays = leadTimeDays + Math.max(0, reviewPeriodDays);
    const coverageDemand = forecastVelocityDaily * coverageDays;

    // σ_d = daily demand standard deviation; σ_L = lead-time standard deviation
    // in days. Combined variance over the protection window:
    //   Var = (L+R)·σ_d² + d²·σ_L²
    const sigmaDemand = forecastVelocityDaily * demandCoefficientOfVariation;
    const sigmaLeadTimeDays = leadTimeDays * (leadTimeVariabilityPct / 100);
    const variance =
      coverageDays * Math.pow(sigmaDemand, 2) +
      Math.pow(forecastVelocityDaily, 2) * Math.pow(sigmaLeadTimeDays, 2);
    const safetyStock = zScore * Math.sqrt(variance);
    const reorderPoint = leadTimeDemand + safetyStock;

    return {
      safetyStock: Math.ceil(safetyStock),
      reorderPoint: Math.ceil(reorderPoint),
      leadTimeDemand: Number(leadTimeDemand.toFixed(2)),
      coverageDemand: Number(coverageDemand.toFixed(2)),
      safetyStockFormula:
        `z=${zScore} · √(${coverageDays}·(${sigmaDemand.toFixed(3)})² + ` +
        `${forecastVelocityDaily.toFixed(3)}²·(${sigmaLeadTimeDays.toFixed(2)})²) = ${safetyStock.toFixed(2)}`,
      zScore,
    };
  }

  private getZScore(serviceLevelPct: number): number {
    return serviceLevelZ(serviceLevelPct);
  }
}
