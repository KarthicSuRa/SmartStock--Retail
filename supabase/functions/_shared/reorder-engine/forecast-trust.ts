// /supabase/functions/_shared/reorder-engine/forecast-trust.ts
//
// Pure trust evaluation for persisted quantile forecasts. Keeping this out of
// the edge function makes the governance rule testable:
//
//   A quantile forecast may replace the statistical formula ONLY when an
//   accuracy record exists and its measured (backtest or matured) metrics are
//   inside the agreed thresholds.
//
// Previously a missing accuracy row was treated as "no evidence of drift" and
// the forecast was trusted. That inverted the burden of proof.

export interface PersistedForecastRow {
  horizon_days: number;
  model_version: string;
  p50_qty: number;
  p90_qty: number;
  /** Newest generated_at wins when two model versions coexist. */
  generated_at?: string | null;
  forecast_date?: string | null;
}

export interface ForecastAccuracyEvidence {
  status?: string | null;
  /** Verdict on matured forecasts; DRIFT overrides a passing backtest. */
  live_status?: string | null;
  backtest_wape?: number | string | null;
  backtest_p90_coverage?: number | string | null;
  wape?: number | string | null;
  p90_coverage?: number | string | null;
}

export interface SelectedForecastVersion {
  version: string;
  rows: PersistedForecastRow[];
  latestTimestamp: string;
}

export interface ForecastTrustInput {
  rows: PersistedForecastRow[];
  accuracy: ForecastAccuracyEvidence | null;
  leadTimeDays: number;
  /** First day the order has to cover (UTC, YYYY-MM-DD). Defaults to today. */
  today?: string;
  maxWape?: number;
  minCoverage?: number;
}

export interface ForecastTrustResult {
  trusted: boolean;
  modelVersion: string | null;
  windowRows: PersistedForecastRow[];
  drifted: boolean;
  reason: string;
}

const DEFAULT_MAX_WAPE = 0.35;
const DEFAULT_MIN_COVERAGE = 0.8;

function timestampOf(row: PersistedForecastRow): string {
  return String(row.generated_at ?? row.forecast_date ?? '');
}

/**
 * Pick a single model version. The newest generation wins, so a freshly
 * produced v2 is not displaced by a larger set of stale v1 rows. Row count and
 * version string only break ties, deterministically.
 */
export function selectForecastVersion(rows: PersistedForecastRow[]): SelectedForecastVersion | null {
  if (!rows.length) return null;

  const byVersion = new Map<string, PersistedForecastRow[]>();
  for (const row of rows) {
    const version = String(row.model_version ?? '');
    const list = byVersion.get(version) ?? [];
    list.push(row);
    byVersion.set(version, list);
  }

  const candidates: SelectedForecastVersion[] = Array.from(byVersion.entries()).map(([version, versionRows]) => ({
    version,
    rows: versionRows,
    latestTimestamp: versionRows.reduce((latest, row) => {
      const value = timestampOf(row);
      return value > latest ? value : latest;
    }, ''),
  }));

  candidates.sort((a, b) =>
    b.latestTimestamp.localeCompare(a.latestTimestamp) ||
    b.rows.length - a.rows.length ||
    b.version.localeCompare(a.version)
  );

  return candidates[0] ?? null;
}

function numeric(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function evaluateForecastTrust(input: ForecastTrustInput): ForecastTrustResult {
  const selected = selectForecastVersion(input.rows);
  if (!selected) {
    return {
      trusted: false,
      modelVersion: null,
      windowRows: [],
      drifted: false,
      reason: 'no persisted forecast',
    };
  }

  // The window is the next N calendar days, chosen by date. Filtering on
  // horizon_days (counted from the day the forecast ran) shrank the window as
  // the forecast aged, while demand was still divided by the full lead time.
  const days = Math.max(1, Math.ceil(input.leadTimeDays));
  const today = input.today ?? new Date().toISOString().slice(0, 10);
  const last = new Date(Date.parse(`${today}T00:00:00Z`) + (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const windowRows = selected.rows.filter((row) => {
    const date = String(row.forecast_date ?? '').slice(0, 10);
    return date >= today && date <= last;
  });
  const base = {
    modelVersion: selected.version,
    windowRows,
    drifted: false,
  };

  if (!input.accuracy) {
    return { ...base, trusted: false, reason: 'no accuracy record yet; statistical fallback' };
  }

  const status = String(input.accuracy.status ?? '');
  if (status === 'DRIFT' || input.accuracy.live_status === 'DRIFT') {
    return { ...base, trusted: false, drifted: true, reason: 'accuracy status is DRIFT' };
  }
  if (status !== 'PENDING' && status !== 'MEASURED') {
    return {
      ...base,
      trusted: false,
      reason: `accuracy status ${status || 'UNKNOWN'} is not usable for automation`,
    };
  }

  // Metrics are required. A PENDING row without metrics (for example an old
  // schema or a failed backtest write) is not evidence of accuracy.
  const wape = numeric(input.accuracy.backtest_wape ?? input.accuracy.wape);
  const coverage = numeric(input.accuracy.backtest_p90_coverage ?? input.accuracy.p90_coverage);
  if (wape === null || coverage === null) {
    return { ...base, trusted: false, reason: 'accuracy record has incomplete metrics' };
  }

  const maxWape = input.maxWape ?? DEFAULT_MAX_WAPE;
  const minCoverage = input.minCoverage ?? DEFAULT_MIN_COVERAGE;

  if (wape > maxWape) {
    return { ...base, trusted: false, reason: `WAPE ${wape} exceeds ${maxWape}` };
  }
  if (coverage < minCoverage) {
    return { ...base, trusted: false, reason: `P90 coverage ${coverage} is below ${minCoverage}` };
  }

  // A partial window would understate demand, so every day must be covered.
  if (windowRows.length < days) {
    return {
      ...base,
      trusted: false,
      reason: `forecast covers only ${windowRows.length} of the next ${days} days`,
    };
  }

  return { ...base, trusted: true, reason: 'accuracy within thresholds' };
}
