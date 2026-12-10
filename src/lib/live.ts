'use client';

// /src/lib/live.ts
// Shared helpers for screens that read live Supabase data. Every screen uses
// the same contract: loading, an error string (never replaced by sample data),
// and a refresh function.

import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from '@/lib/supabase';

export interface LiveState<T> {
  data: T;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

/**
 * Runs `fetcher` when `enabled` and whenever a dependency changes. `initial`
 * is what the screen shows before the first load and when disabled.
 */
export function useLive<T>(
  fetcher: () => Promise<T>,
  deps: unknown[],
  initial: T,
  enabled = true,
): LiveState<T> {
  const [data, setData] = useState<T>(initial);
  const [loading, setLoading] = useState<boolean>(enabled);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  useEffect(() => {
    if (!enabled) {
      setData(initial);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetcherRef.current()
      .then((d) => { if (!cancelled) setData(d); })
      .catch((e) => { if (!cancelled) setError(e?.message ?? String(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, tick, ...deps]);

  const refresh = useCallback(() => setTick((t) => t + 1), []);
  return { data, loading, error, refresh };
}

/** Throws the PostgREST error so useLive surfaces it. */
export function must<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw new Error(res.error.message);
  return (res.data ?? ([] as unknown)) as T;
}

/** Reads every page of a query (PostgREST caps a response at 1000 rows). */
export async function fetchAllRows<T>(
  build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  maxRows = 20_000,
): Promise<T[]> {
  const rows: T[] = [];
  const page = 1000;
  for (let from = 0; from < maxRows; from += page) {
    const { data, error } = await build(from, from + page - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < page) break;
  }
  return rows;
}

export const num = (v: unknown): number | null =>
  v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v);

export const eur = (v: number | null | undefined, digits = 0): string =>
  v == null ? '—' : `€${Number(v).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;

export const qty = (v: number | null | undefined, uom?: string | null): string =>
  v == null ? '—' : `${Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 })}${uom ? ` ${uom}` : ''}`;

export const pct = (v: number | null | undefined, digits = 1): string =>
  v == null || !Number.isFinite(Number(v)) ? '—' : `${Number(v).toFixed(digits)}%`;

export const humanize = (s: string | null | undefined): string =>
  !s ? '' : s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

export const CASE_TYPE_LABEL: Record<string, string> = {
  STOCKOUT_RISK: 'Stockout risk',
  INVENTORY_UNCERTAINTY: 'Low inventory confidence',
  SAP_VARIANCE: 'Difference with SAP',
  EXPIRY_RISK: 'Expiry risk',
  REPLENISHMENT_REQUIRED: 'Replenishment required',
  SHRINK_SUSPECTED: 'Shrink suspected',
  SAP_POST_FAILURE: 'SAP posting failed',
  POS_FEED_FAILURE: 'POS feed stalled',
};

export const STOCK_STATUS_LABEL: Record<string, string> = {
  CRITICAL_RISK: 'Critical',
  STOCKOUT_IMMINENT: 'Stockout imminent',
  REPLENISHMENT_NEEDED: 'Reorder',
  HEALTHY: 'Healthy',
};

export const STOCK_STATUS_BADGE: Record<string, 'critical' | 'warning' | 'degraded' | 'healthy'> = {
  CRITICAL_RISK: 'critical',
  STOCKOUT_IMMINENT: 'warning',
  REPLENISHMENT_NEEDED: 'degraded',
  HEALTHY: 'healthy',
};

export interface PlanningRow {
  store_id: string;
  store_name: string | null;
  material_id: string;
  sku: string;
  description: string | null;
  material_group: string | null;
  is_perishable: boolean | null;
  uom: string | null;
  sap_baseline_qty: number | null;
  on_hand_qty: number | null;
  reserved_qty: number | null;
  in_transit_qty: number | null;
  available_qty: number | null;
  unit_cost: number | null;
  forecast_velocity_daily: number | null;
  safety_stock: number | null;
  reorder_point: number | null;
  lead_time_days: number | null;
  confidence_score: number | null;
  confidence_classification: string | null;
  reconciliation_status: string | null;
  last_movement_at: string | null;
  runout_days: number | null;
  stock_status: string;
}

export const PLANNING_COLUMNS =
  'store_id, store_name, material_id, sku, description, material_group, is_perishable, uom, sap_baseline_qty, on_hand_qty, reserved_qty, in_transit_qty, available_qty, unit_cost, forecast_velocity_daily, safety_stock, reorder_point, lead_time_days, confidence_score, confidence_classification, reconciliation_status, last_movement_at, runout_days, stock_status';

/** All planning rows for one store (or every store the user can see). */
export async function fetchPlanning(storeId: string | null): Promise<PlanningRow[]> {
  const rows = await fetchAllRows<PlanningRow>((from, to) => {
    let q = supabase.from('v_inventory_planning').select(PLANNING_COLUMNS).order('sku').range(from, to);
    if (storeId) q = q.eq('store_id', storeId);
    return q as any;
  });
  return rows.map((r) => ({
    ...r,
    sap_baseline_qty: num(r.sap_baseline_qty),
    on_hand_qty: num(r.on_hand_qty),
    reserved_qty: num(r.reserved_qty),
    in_transit_qty: num(r.in_transit_qty),
    available_qty: num(r.available_qty),
    unit_cost: num(r.unit_cost),
    forecast_velocity_daily: num(r.forecast_velocity_daily),
    safety_stock: num(r.safety_stock),
    reorder_point: num(r.reorder_point),
    lead_time_days: num(r.lead_time_days),
    confidence_score: num(r.confidence_score),
    runout_days: num(r.runout_days),
  }));
}

export interface CaseRow {
  id: string;
  case_type: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  status: string;
  location_id: string | null;
  material_id: string | null;
  sku: string | null;
  financial_exposure: number | null;
  detected_at: string;
  due_at: string | null;
  assigned_user: string | null;
  recommended_action: Record<string, any> | null;
}

export const OPEN_STATUSES = ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_APPROVAL'];

export async function fetchOpenCases(storeId: string | null): Promise<CaseRow[]> {
  return fetchAllRows<CaseRow>((from, to) => {
    let q = supabase
      .from('operational_cases')
      .select('id, case_type, severity, status, location_id, material_id, sku, financial_exposure, detected_at, due_at, assigned_user, recommended_action')
      .in('status', OPEN_STATUSES)
      .order('detected_at', { ascending: false })
      .range(from, to);
    if (storeId) q = q.eq('location_id', storeId);
    return q as any;
  });
}

const SEVERITY_ORDER: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
export function sortCases(cases: CaseRow[]): CaseRow[] {
  return [...cases].sort((a, b) =>
    (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9) ||
    String(a.due_at ?? '9999').localeCompare(String(b.due_at ?? '9999')) ||
    (num(b.financial_exposure) ?? 0) - (num(a.financial_exposure) ?? 0));
}

/** Sum of known exposure, and how many cases have none. */
export function exposureSummary(cases: CaseRow[]): { known: number; unknown: number } {
  let known = 0;
  let unknown = 0;
  for (const c of cases) {
    const v = num(c.financial_exposure);
    if (v == null) unknown++;
    else known += v;
  }
  return { known, unknown };
}

export function downloadCsv(filename: string, rows: Record<string, unknown>[]): void {
  if (!rows.length) return;
  const headers = Object.keys(rows[0]);
  const esc = (v: unknown) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [headers.join(','), ...rows.map((r) => headers.map((h) => esc(r[h])).join(','))].join('\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** Plain-language names of inventory event types. */
export const EVENT_LABEL: Record<string, string> = {
  SAP_CHECKPOINT: 'SAP stock checkpoint',
  SALE: 'Sale',
  SALE_REVERSAL: 'Sale reversed',
  RETURN: 'Customer return',
  GOODS_RECEIPT: 'Goods received',
  TRANSFER_IN: 'Transfer in',
  TRANSFER_OUT: 'Transfer out',
  DAMAGE: 'Damage write-off',
  EXPIRY: 'Expiry write-off',
  PHYSICAL_COUNT: 'Physical count',
  COUNT_ADJUSTMENT: 'Count adjustment',
  MANUAL_ADJUSTMENT: 'Manual adjustment',
  RESERVATION: 'Reserved',
  RESERVATION_RELEASE: 'Reservation released',
};

/** SAP plant code of a store (store tasks, bins and messages are keyed by plant). */
export async function fetchStorePlant(storeId: string): Promise<string | null> {
  const { data, error } = await supabase.from('stores').select('sap_plant_code').eq('id', storeId).maybeSingle();
  if (error) throw new Error(error.message);
  return (data?.sap_plant_code as string | undefined) ?? null;
}
