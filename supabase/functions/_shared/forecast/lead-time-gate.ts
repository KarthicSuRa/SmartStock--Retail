// /supabase/functions/_shared/forecast/lead-time-gate.ts
//
// Decides whether a forecast is accurate enough to order from. It judges
// weekly totals, because an order covers total demand over the lead time:
// day-by-day error is large even for a perfect forecast of a slow seller.
//
// Thresholds were chosen on simulated demand. Re-check them on real sales.

export interface WeekOutcome {
  actual: number;
  forecast: number;
  /** What a plain 4-week average would have predicted, when known. */
  simple?: number;
}

export interface WeeklyVerdict {
  passed: boolean;
  weeks: number;
  wape: number;
  simpleWape: number | null;
  recentShift: boolean;
  reason: string;
}

export const GATE_WEEKS = 12;
const MAX_WEEKLY_WAPE = 0.35;
/** The forecast may be this much worse than the plain average. */
const SIMPLE_TOLERANCE = 1.05;
const RECENT_WEEKS = 2;
const RECENT_MIN_MISS = 0.2;
const RECENT_MIN_Z = 2;
/** Median absolute error to standard deviation, for normal errors. */
const MAD_TO_SIGMA = 1.4826;

const sum = (values: number[]) => values.reduce((s, v) => s + v, 0);

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * True when the last two weeks are off by more than 20% AND by more than this
 * item's usual weekly miss explains. Weeks are ordered oldest first.
 */
export function hasRecentShift(weeks: WeekOutcome[]): boolean {
  if (weeks.length <= RECENT_WEEKS) return false;
  const recent = weeks.slice(-RECENT_WEEKS);
  const miss = Math.abs(sum(recent.map((w) => w.actual - w.forecast)));
  if (miss <= RECENT_MIN_MISS * sum(recent.map((w) => w.forecast))) return false;
  const sigma = MAD_TO_SIGMA * median(weeks.slice(0, -RECENT_WEEKS).map((w) => Math.abs(w.actual - w.forecast)));
  return miss > RECENT_MIN_Z * Math.sqrt(RECENT_WEEKS) * sigma;
}

export function judgeWeeks(weeks: WeekOutcome[]): WeeklyVerdict {
  const total = sum(weeks.map((w) => w.actual));
  const error = sum(weeks.map((w) => Math.abs(w.actual - w.forecast)));
  const wape = total > 0 ? error / total : (error > 0 ? 1 : 0);
  const compared = weeks.length > 0 && weeks.every((w) => w.simple !== undefined);
  const simpleError = compared ? sum(weeks.map((w) => Math.abs(w.actual - w.simple!))) : 0;
  const recentShift = hasRecentShift(weeks);

  const failures: string[] = [];
  if (!weeks.length) failures.push('no complete week to judge');
  if (wape > MAX_WEEKLY_WAPE) failures.push(`weekly error ${wape.toFixed(2)} exceeds ${MAX_WEEKLY_WAPE}`);
  if (compared && error > SIMPLE_TOLERANCE * simpleError) failures.push('worse than a 4-week average');
  if (recentShift) failures.push('the last two weeks are unusually far off');

  return {
    passed: failures.length === 0,
    weeks: weeks.length,
    wape: Number(wape.toFixed(4)),
    simpleWape: compared ? Number((total > 0 ? simpleError / total : (simpleError > 0 ? 1 : 0)).toFixed(4)) : null,
    recentShift,
    reason: failures.join('; ') || 'weekly totals within thresholds',
  };
}
