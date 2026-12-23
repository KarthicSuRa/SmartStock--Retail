// /supabase/functions/_shared/forecast/baseline-forecaster.ts
//
// A deterministic, explainable demand baseline with calibrated uncertainty.
//
// V3: slower level smoothing, and a trend only after a sustained climb or fall
// (the V2 trend reacted to noise). Trust is judged on weekly totals.
//
// V2 changes (deliberately still NOT a trained ML model):
//   - annual seasonality via damped Fourier harmonics (only when enough history)
//   - context-adjusted history (promotions/weather do not inflate the level)
//   - censored stockout days are imputed from the current level, not dropped
//   - P10/P50/P90/P95 with split-conformal signed-residual calibration
//   - rolling-origin backtest instead of one lucky 14-day holdout
//   - pinball loss, MASE and P10 coverage so calibration is measurable
//
// It remains the reference any ML model must beat, with honest out-of-sample
// numbers rather than a confidence score.

import { GATE_WEEKS, judgeWeeks, type WeekOutcome, type WeeklyVerdict } from './lead-time-gate.ts';

export const BASELINE_MODEL_VERSION = 'baseline-seasonal-ewma-v3';

export interface DemandObservation {
  date: string; // YYYY-MM-DD
  qty: number;
  stockout?: boolean;
}

export interface ContextFeature {
  date: string; // YYYY-MM-DD
  /** Multipliers already validated by ContextMultipliers (1 = neutral). */
  weather: number;
  holiday: number;
  promotion: number;
  /** Optional local-event/business-configured uplift. */
  localEvent?: number;
}

export interface ForecastPoint {
  date: string;
  horizonDays: number;
  p10: number;
  p50: number;
  p90: number;
  p95: number;
  level: number;
  weekdayFactor: number;
  trendFactor: number;
  contextFactor: number;
  annualFactor: number;
}

export interface BacktestMetrics {
  wape: number;
  bias: number;
  p10Coverage: number;
  p50Coverage: number;
  p90Coverage: number;
  pinballLoss: number;
  mase: number;
  naiveWape: number;
  intervalWidth: number;
  sampleDays: number;
  folds: number;
}

export interface ForecastResult {
  modelVersion: string;
  points: ForecastPoint[];
  backtest: BacktestMetrics | null;
  /** Null until there is enough history to judge GATE_WEEKS weekly totals. */
  leadTime: (WeeklyVerdict & { p90Coverage: number; sampleDays: number }) | null;
  diagnostics: {
    historyDays: number;
    usableDays: number;
    stockoutDays: number;
    imputedStockoutDays: number;
    contextDaysAvailable: number;
    level: number;
    trendFactor: number;
    annualSeasonalityEnabled: boolean;
    uncertaintyMultiplier: number;
    calibrationFolds: number;
    quantileOffsets: { p10: number; p90: number; p95: number };
  };
}

const DAY_MS = 86400000;
const WEEKDAY_WINDOW = 56;
const WEEKDAY_PRIOR_OBS = 4;
const LEVEL_WINDOW = 28;
const FOLD_DAYS = 14;
const MAX_FOLDS = 6;
const MIN_TRAIN_DAYS = 21;
const ALPHA = 0.05;
const TREND_WINDOW = 84; // compared as three blocks of four weeks
const TREND_MIN_Z = 2; // first block to last
const TREND_STEP_Z = 0.5; // each block to the next, same direction
const MIN_ANNUAL_DAYS = 200;
const HARMONICS = 2;

interface QuantileOffsets {
  p10: number;
  p90: number;
  p95: number;
}

const FALLBACK_OFFSETS: QuantileOffsets = { p10: -0.3, p90: 0.3, p95: 0.45 };

function iso(date: Date): string {
  return date.toISOString().split('T')[0];
}

function addDays(dateStr: string, days: number): string {
  return iso(new Date(new Date(`${dateStr}T00:00:00Z`).getTime() + days * DAY_MS));
}

function dayOfYear(dateStr: string): number {
  const date = new Date(`${dateStr}T00:00:00Z`);
  const start = Date.UTC(date.getUTCFullYear(), 0, 1);
  return Math.floor((date.getTime() - start) / DAY_MS);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function mean(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Linear-interpolated quantile on an already sorted array. */
function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const position = clamp(q, 0, 1) * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}

interface Prepared {
  /** One value per calendar day, with stockout days marked but still dated. */
  days: Array<{ date: string; qty: number; stockout: boolean }>;
  usable: Array<{ date: string; qty: number }>;
}

function prepare(history: DemandObservation[]): Prepared {
  const byDate = new Map<string, DemandObservation>();
  for (const row of history) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date)) continue;
    byDate.set(row.date, {
      date: row.date,
      qty: Math.max(0, Number(row.qty) || 0),
      stockout: row.stockout === true,
    });
  }
  if (!byDate.size) return { days: [], usable: [] };

  const dates = Array.from(byDate.keys()).sort();
  const days: Prepared['days'] = [];
  for (
    let d = new Date(`${dates[0]}T00:00:00Z`).getTime();
    d <= new Date(`${dates[dates.length - 1]}T00:00:00Z`).getTime();
    d += DAY_MS
  ) {
    const date = iso(new Date(d));
    const row = byDate.get(date);
    days.push({
      date,
      qty: row?.qty ?? 0,
      stockout: row?.stockout ?? false,
    });
  }

  return {
    days,
    // Stockout days are censored: zero sales there means "no observation",
    // not "no demand". They are imputed in the model series, not treated as 0.
    usable: days.filter((d) => !d.stockout).map((d) => ({ date: d.date, qty: d.qty })),
  };
}

function truncate(prepared: Prepared, lastDate: string): Prepared {
  return {
    days: prepared.days.filter((d) => d.date <= lastDate),
    usable: prepared.usable.filter((d) => d.date <= lastDate),
  };
}

function weekdayFactors(usable: Prepared['usable']): number[] {
  const window = usable.slice(-WEEKDAY_WINDOW);
  const totals = new Array(7).fill(0);
  const counts = new Array(7).fill(0);
  for (const row of window) {
    const wd = new Date(`${row.date}T00:00:00Z`).getUTCDay();
    totals[wd] += row.qty;
    counts[wd]++;
  }
  const overall = mean(window.map((row) => row.qty));
  if (overall <= 0) return new Array(7).fill(1);

  // Shrink sparse weekdays toward the overall level instead of letting one
  // observation define a factor.
  return totals.map((total, index) => {
    const shrunk = (total + overall * WEEKDAY_PRIOR_OBS) / (counts[index] + WEEKDAY_PRIOR_OBS);
    return clamp(shrunk / overall, 0.4, 2.5);
  });
}

interface AnnualModel {
  coefficients: number[] | null;
  mean: number;
}

function solveLinearSystem(matrix: number[][], vector: number[]): number[] | null {
  const n = vector.length;
  const a = matrix.map((row) => row.slice());
  const b = vector.slice();

  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    }
    if (Math.abs(a[pivot][col]) < 1e-9) return null;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    [b[col], b[pivot]] = [b[pivot], b[col]];

    for (let row = col + 1; row < n; row++) {
      const factor = a[row][col] / a[col][col];
      for (let k = col; k < n; k++) a[row][k] -= factor * a[col][k];
      b[row] -= factor * b[col];
    }
  }

  const solution = new Array(n).fill(0);
  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row];
    for (let col = row + 1; col < n; col++) sum -= a[row][col] * solution[col];
    solution[row] = sum / a[row][row];
  }
  return solution;
}

/**
 * Damped Fourier seasonality. Annual factors are only fitted when there is at
 * least ~7 months of history; otherwise they stay neutral rather than
 * extrapolating a cycle from a fragment.
 */
function fitAnnual(usable: Prepared['usable'], factors: number[]): AnnualModel {
  if (usable.length < MIN_ANNUAL_DAYS) return { coefficients: null, mean: 1 };

  const ys = usable.map((row) => {
    const weekday = new Date(`${row.date}T00:00:00Z`).getUTCDay();
    return row.qty / Math.max(0.01, factors[weekday]);
  });
  const yMean = mean(ys);
  if (yMean <= 0) return { coefficients: null, mean: 1 };

  const width = 1 + HARMONICS * 2;
  const xtx: number[][] = Array.from({ length: width }, () => new Array(width).fill(0));
  const xty: number[] = new Array(width).fill(0);

  for (let i = 0; i < usable.length; i++) {
    const angle = (2 * Math.PI * dayOfYear(usable[i].date)) / 365.25;
    const row = [1];
    for (let k = 1; k <= HARMONICS; k++) {
      row.push(Math.cos(k * angle), Math.sin(k * angle));
    }
    for (let a = 0; a < width; a++) {
      for (let b = 0; b < width; b++) xtx[a][b] += row[a] * row[b];
      xty[a] += row[a] * ys[i];
    }
  }

  // Ridge keeps the cycle conservative when the history is short or noisy.
  for (let i = 1; i < width; i++) xtx[i][i] += 1.0;

  const coefficients = solveLinearSystem(xtx, xty);
  return { coefficients, mean: yMean };
}

function annualFactor(date: string, model: AnnualModel): number {
  if (!model.coefficients || model.mean <= 0) return 1;
  const angle = (2 * Math.PI * dayOfYear(date)) / 365.25;
  let prediction = model.coefficients[0];
  for (let k = 1; k <= HARMONICS; k++) {
    prediction += model.coefficients[k * 2 - 1] * Math.cos(k * angle);
    prediction += model.coefficients[k * 2] * Math.sin(k * angle);
  }
  const ratio = prediction / model.mean;
  // Damp the fitted cycle: one year of data should not dominate the level.
  return clamp(1 + (ratio - 1) * 0.5, 0.6, 1.6);
}

function contextFor(featureMap: Map<string, ContextFeature>, date: string): number {
  const feature = featureMap.get(date);
  if (!feature) return 1;
  return clamp(
    feature.weather * feature.holiday * feature.promotion * (feature.localEvent ?? 1),
    0.5,
    3,
  );
}

function ewma(values: number[]): number {
  if (!values.length) return 0;
  let level = mean(values.slice(0, Math.min(7, values.length)));
  for (const value of values) level = ALPHA * value + (1 - ALPHA) * level;
  return level;
}

/**
 * Level at the middle of the coming week, from a straight line through the last
 * 12 weeks - but only when each 4-week block moved the same way and the total
 * change is clearly above noise. A single jump or ordinary noise returns null.
 */
function sustainedTrendLevel(values: number[]): number | null {
  if (values.length < TREND_WINDOW) return null;
  const y = values.slice(-TREND_WINDOW);
  const size = TREND_WINDOW / 3;
  const [first, second, third] = [0, 1, 2].map((i) => {
    const block = y.slice(i * size, (i + 1) * size);
    const m = mean(block);
    const variance = block.reduce((s, x) => s + (x - m) ** 2, 0) / (size - 1);
    return { m, v: variance / size };
  });
  const z = (a: typeof first, b: typeof first) => (b.m - a.m) / Math.sqrt(a.v + b.v || 1);
  const step1 = z(first, second);
  const step2 = z(second, third);
  if (
    Math.sign(step1) !== Math.sign(step2) ||
    Math.min(Math.abs(step1), Math.abs(step2)) < TREND_STEP_Z ||
    Math.abs(z(first, third)) < TREND_MIN_Z
  ) return null;

  const middle = (y.length - 1) / 2;
  const average = mean(y);
  let numerator = 0;
  let denominator = 0;
  y.forEach((value, i) => {
    numerator += (i - middle) * (value - average);
    denominator += (i - middle) ** 2;
  });
  return Math.max(0, average + (numerator / denominator) * (y.length + 3 - middle));
}

interface FittedModel {
  factors: number[];
  annual: AnnualModel;
  level: number;
  trend: number;
  lastDate: string;
  imputedStockoutDays: number;
}

function fitModel(prepared: Prepared, featureMap: Map<string, ContextFeature>): FittedModel {
  const factors = weekdayFactors(prepared.usable);
  const annual = fitAnnual(prepared.usable, factors);
  const lastDate = prepared.days[prepared.days.length - 1]?.date ?? iso(new Date());

  const usableByDate = new Map(prepared.usable.map((row) => [row.date, row.qty]));
  const window = prepared.days.slice(-LEVEL_WINDOW);

  const initialDeseasonalized = prepared.usable.slice(-LEVEL_WINDOW).map((row) => {
    const weekday = new Date(`${row.date}T00:00:00Z`).getUTCDay();
    const denominator = Math.max(
      0.01,
      factors[weekday] * annualFactor(row.date, annual) * contextFor(featureMap, row.date),
    );
    return row.qty / denominator;
  });
  const preliminaryLevel = ewma(initialDeseasonalized);

  let imputedStockoutDays = 0;
  const series = window.map((day) => {
    const weekday = new Date(`${day.date}T00:00:00Z`).getUTCDay();
    const denominator = Math.max(
      0.01,
      factors[weekday] * annualFactor(day.date, annual) * contextFor(featureMap, day.date),
    );

    if (day.stockout) {
      // Censored demand: credit the expected level instead of a fake zero.
      imputedStockoutDays++;
      return preliminaryLevel;
    }
    const qty = usableByDate.get(day.date) ?? day.qty;
    return qty / denominator;
  });

  const slow = ewma(series);
  const line = sustainedTrendLevel(prepared.usable.slice(-TREND_WINDOW).map((row) => {
    const weekday = new Date(`${row.date}T00:00:00Z`).getUTCDay();
    return row.qty / Math.max(
      0.01,
      factors[weekday] * annualFactor(row.date, annual) * contextFor(featureMap, row.date),
    );
  }));

  return {
    factors,
    annual,
    // Downstream the two are multiplied: level × trend is the trend line.
    level: line === null || slow > 0 ? slow : line,
    trend: line !== null && slow > 0 ? line / slow : 1,
    lastDate,
    imputedStockoutDays,
  };
}

function normaliseOffsets(ratios: number[]): QuantileOffsets {
  if (ratios.length < 10) return FALLBACK_OFFSETS;
  const sorted = ratios.slice().sort((a, b) => a - b);
  const p10 = clamp(quantile(sorted, 0.1), -0.95, -0.01);
  const p90 = clamp(quantile(sorted, 0.9), 0.01, 2);
  const p95 = clamp(quantile(sorted, 0.95), p90, 3);
  return { p10, p90, p95 };
}

function predict(
  model: FittedModel,
  featureMap: Map<string, ContextFeature>,
  horizonDays: number,
  offsets: QuantileOffsets,
): ForecastPoint[] {
  const points: ForecastPoint[] = [];
  for (let h = 1; h <= horizonDays; h++) {
    const date = addDays(model.lastDate, h);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    const weekdayFactorValue = model.factors[weekday];
    const annualFactorValue = annualFactor(date, model.annual);
    const contextFactor = contextFor(featureMap, date);
    const p50 = Math.max(0, model.level * weekdayFactorValue * annualFactorValue * contextFactor * model.trend);

    const p10 = Math.max(0, p50 * (1 + offsets.p10));
    const p90 = Math.max(p50, p50 * (1 + offsets.p90));
    const p95 = Math.max(p90, p50 * (1 + offsets.p95));

    points.push({
      date,
      horizonDays: h,
      p10: round3(p10),
      p50: round3(p50),
      p90: round3(p90),
      p95: round3(p95),
      level: round3(model.level),
      weekdayFactor: round3(weekdayFactorValue),
      trendFactor: round3(model.trend),
      contextFactor: round3(contextFactor),
      annualFactor: round3(annualFactorValue),
    });
  }
  return points;
}

interface Fold {
  model: FittedModel;
  points: ForecastPoint[];
  actual: Map<string, number>;
  train: Prepared;
}

function pinballLoss(actual: number, predicted: number, q: number): number {
  return actual >= predicted ? q * (actual - predicted) : (1 - q) * (predicted - actual);
}

interface RollResult {
  backtest: BacktestMetrics | null;
  offsets: QuantileOffsets;
  folds: number;
}

/**
 * Walk-forward evaluation. Every fold trains only on data before its window,
 * and the metrics come from the newest fold whose quantiles were calibrated on
 * older folds.
 */
function rollingBacktest(prepared: Prepared, featureMap: Map<string, ContextFeature>): RollResult {
  const usable = prepared.usable;
  if (usable.length < MIN_TRAIN_DAYS + FOLD_DAYS) {
    return { backtest: null, offsets: FALLBACK_OFFSETS, folds: 0 };
  }

  const folds: Fold[] = [];
  let end = usable.length;
  while (folds.length < MAX_FOLDS && end - FOLD_DAYS >= MIN_TRAIN_DAYS) {
    const trainUsable = usable.slice(0, end - FOLD_DAYS);
    const testUsable = usable.slice(end - FOLD_DAYS, end);
    const train = truncate(prepared, trainUsable[trainUsable.length - 1].date);
    const model = fitModel(train, featureMap);
    const points = predict(model, featureMap, FOLD_DAYS, FALLBACK_OFFSETS);
    const actual = new Map(testUsable.map((row) => [row.date, row.qty]));
    folds.unshift({ model, points, actual, train });
    end -= FOLD_DAYS;
  }
  if (!folds.length) return { backtest: null, offsets: FALLBACK_OFFSETS, folds: 0 };

  const ratioValues: number[] = [];
  const collect = (fold: Fold) => {
    for (const point of fold.points) {
      const actualValue = fold.actual.get(point.date);
      if (actualValue === undefined) continue;
      const denominator = Math.max(0.5, point.p50);
      ratioValues.push((actualValue - point.p50) / denominator);
    }
  };

  const calibrationFolds = folds.length > 1 ? folds.slice(0, -1) : folds;
  calibrationFolds.forEach(collect);
  const offsets = normaliseOffsets(ratioValues);

  const evalFold = folds[folds.length - 1];
  const evalPoints = predict(evalFold.model, featureMap, FOLD_DAYS, offsets);

  let absError = 0;
  let signedError = 0;
  let actualTotal = 0;
  let p10Hits = 0;
  let p50Hits = 0;
  let p90Hits = 0;
  let pinball = 0;
  let intervalWidth = 0;
  let samples = 0;
  const maeTerms: number[] = [];
  const seasonalTerms: number[] = [];

  const actualByDate = new Map(prepared.usable.map((row) => [row.date, row.qty]));

  for (const point of evalPoints) {
    const actual = evalFold.actual.get(point.date);
    if (actual === undefined) continue;
    samples++;
    absError += Math.abs(actual - point.p50);
    signedError += point.p50 - actual;
    actualTotal += actual;
    if (actual <= point.p10) p10Hits++;
    if (actual <= point.p50) p50Hits++;
    if (actual <= point.p90) p90Hits++;
    pinball += (
      pinballLoss(actual, point.p10, 0.1) +
      pinballLoss(actual, point.p50, 0.5) +
      pinballLoss(actual, point.p90, 0.9)
    ) / 3;
    intervalWidth += point.p90 - point.p10;
    maeTerms.push(Math.abs(actual - point.p50));

    const lag = actualByDate.get(addDays(point.date, -7)) ?? actualByDate.get(addDays(point.date, -1));
    if (lag !== undefined) seasonalTerms.push(Math.abs(actual - lag));
  }

  if (!samples) return { backtest: null, offsets, folds: folds.length };

  const wape = actualTotal > 0
    ? absError / actualTotal
    : (absError > 0 ? 1 : 0);
  const bias = actualTotal > 0 ? signedError / actualTotal : 0;
  const naive = mean(evalFold.train.usable.map((row) => row.qty));
  const naiveError = evalFold.actual.size
    ? Array.from(evalFold.actual.values()).reduce((sum, value) => sum + Math.abs(value - naive), 0)
    : 0;
  const naiveTotal = Array.from(evalFold.actual.values()).reduce((sum, value) => sum + value, 0);
  const naiveWape = naiveTotal > 0 ? naiveError / naiveTotal : (naiveError > 0 ? 1 : 0);

  const seasonalScale = mean(seasonalTerms);
  const mae = mean(maeTerms);
  const mase = seasonalScale > 0 ? mae / seasonalScale : (mae > 0 ? mae : 0);

  return {
    offsets,
    folds: folds.length,
    backtest: {
      wape: Number(wape.toFixed(4)),
      bias: Number(bias.toFixed(4)),
      p10Coverage: Number((p10Hits / samples).toFixed(4)),
      p50Coverage: Number((p50Hits / samples).toFixed(4)),
      p90Coverage: Number((p90Hits / samples).toFixed(4)),
      pinballLoss: Number((pinball / samples).toFixed(4)),
      mase: Number(mase.toFixed(4)),
      naiveWape: Number(naiveWape.toFixed(4)),
      intervalWidth: Number((intervalWidth / samples).toFixed(3)),
      sampleDays: samples,
      folds: folds.length,
    },
  };
}

/**
 * Re-forecasts each of the last GATE_WEEKS weeks from earlier days only and
 * compares weekly totals with what sold. Stockout days are left out.
 */
function leadTimeBacktest(
  prepared: Prepared,
  featureMap: Map<string, ContextFeature>,
  offsets: QuantileOffsets,
): ForecastResult['leadTime'] {
  if (prepared.days.length < (GATE_WEEKS + 4) * 7) return null;

  const weeks: WeekOutcome[] = [];
  let p90Hits = 0;
  let sampleDays = 0;
  for (let k = GATE_WEEKS; k >= 1; k--) {
    const cut = prepared.days.length - k * 7;
    const train = truncate(prepared, prepared.days[cut - 1].date);
    const recent = prepared.days.slice(cut - 28, cut).filter((d) => !d.stockout);
    if (!recent.length) continue;
    const points = predict(fitModel(train, featureMap), featureMap, 7, offsets);
    let actual = 0;
    let forecast = 0;
    let inStock = 0;
    prepared.days.slice(cut, cut + 7).forEach((day, i) => {
      if (day.stockout) return;
      actual += day.qty;
      forecast += points[i].p50;
      inStock++;
      if (day.qty <= points[i].p90) p90Hits++;
    });
    if (!inStock) continue;
    sampleDays += inStock;
    weeks.push({ actual, forecast, simple: mean(recent.map((d) => d.qty)) * inStock });
  }
  // Too many weeks lost to stockouts is missing evidence, not a failure.
  if (weeks.length < GATE_WEEKS - 2) return null;
  return { ...judgeWeeks(weeks), p90Coverage: Number((p90Hits / sampleDays).toFixed(4)), sampleDays };
}

/**
 * Produces a demand forecast with calibrated quantiles and an out-of-sample
 * backtest. The caller decides whether the backtest is good enough to use for
 * automation.
 */
export function forecastDemand(input: {
  history: DemandObservation[];
  features?: ContextFeature[];
  horizonDays: number;
  today?: string;
}): ForecastResult {
  const prepared = prepare(input.history);
  const featureMap = new Map((input.features ?? []).map((feature) => [feature.date, feature]));
  const horizonDays = clamp(Math.floor(input.horizonDays), 1, 90);
  const roll = rollingBacktest(prepared, featureMap);
  const model = fitModel(prepared, featureMap);
  const points = predict(model, featureMap, horizonDays, roll.offsets);
  const first = points[0];
  const uncertaintyMultiplier = first && first.p50 > 0
    ? Number((first.p90 / first.p50).toFixed(3))
    : Number((1 + roll.offsets.p90).toFixed(3));

  return {
    modelVersion: BASELINE_MODEL_VERSION,
    points,
    backtest: roll.backtest,
    leadTime: leadTimeBacktest(prepared, featureMap, roll.offsets),
    diagnostics: {
      historyDays: prepared.days.length,
      usableDays: prepared.usable.length,
      stockoutDays: prepared.days.filter((day) => day.stockout).length,
      imputedStockoutDays: model.imputedStockoutDays,
      contextDaysAvailable: featureMap.size,
      level: round3(model.level),
      trendFactor: round3(model.trend),
      annualSeasonalityEnabled: model.annual.coefficients !== null,
      uncertaintyMultiplier,
      calibrationFolds: roll.folds,
      quantileOffsets: {
        p10: Number(roll.offsets.p10.toFixed(4)),
        p90: Number(roll.offsets.p90.toFixed(4)),
        p95: Number(roll.offsets.p95.toFixed(4)),
      },
    },
  };
}

/** Aggregates forecast points over a horizon into a single order-window band. */
export function aggregateWindow(points: ForecastPoint[], horizonDays: number): {
  p10: number;
  p50: number;
  p90: number;
  p95: number;
} {
  const window = points.filter((point) => point.horizonDays <= horizonDays);
  return {
    p10: Number(window.reduce((sum, point) => sum + point.p10, 0).toFixed(3)),
    p50: Number(window.reduce((sum, point) => sum + point.p50, 0).toFixed(3)),
    p90: Number(window.reduce((sum, point) => sum + point.p90, 0).toFixed(3)),
    p95: Number(window.reduce((sum, point) => sum + point.p95, 0).toFixed(3)),
  };
}
