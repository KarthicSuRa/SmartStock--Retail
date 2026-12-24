'use client';

// /src/lib/analytics.ts
// Management figures computed from live tables only. Each figure says what it
// counts; where the data does not exist yet the value is null, never a guess.

import { supabase } from '@/lib/supabase';
import { wasteByStore, type WasteRow } from './waste';
import { fetchAllRows, num, OPEN_STATUSES } from '@/lib/live';

export interface StoreHealthRow {
  store_id: string;
  store_name: string;
  items: number;
  critical: number;
  atRisk: number;
  lowConfidence: number;
  sapDifferences: number;
  stockValue: number;
  unpriced: number;
  openCases: number;
  awaitingApprovalValue: number;
  awaitingApproval: number;
}

/** One row per store the user can see, from the planning view, cases and requisitions. */
export async function fetchStoreHealth(): Promise<StoreHealthRow[]> {
  const [positions, cases, prs] = await Promise.all([
    fetchAllRows<any>((from, to) => supabase.from('v_inventory_planning')
      .select('store_id, store_name, stock_status, confidence_score, reconciliation_status, on_hand_qty, unit_cost')
      .range(from, to) as any, 100_000),
    fetchAllRows<any>((from, to) => supabase.from('operational_cases')
      .select('location_id').in('status', OPEN_STATUSES).range(from, to) as any),
    fetchAllRows<any>((from, to) => supabase.from('staged_prs')
      .select('store_id, estimated_total_price').in('status', ['staged', 'manager_review']).range(from, to) as any),
  ]);
  const by = new Map<string, StoreHealthRow>();
  const row = (id: string, name?: string) => {
    let r = by.get(id);
    if (!r) {
      r = { store_id: id, store_name: name ?? id, items: 0, critical: 0, atRisk: 0, lowConfidence: 0, sapDifferences: 0, stockValue: 0, unpriced: 0, openCases: 0, awaitingApprovalValue: 0, awaitingApproval: 0 };
      by.set(id, r);
    }
    if (name) r.store_name = name;
    return r;
  };
  for (const p of positions) {
    const r = row(p.store_id, p.store_name);
    r.items++;
    if (p.stock_status === 'CRITICAL_RISK') r.critical++;
    if (p.stock_status !== 'HEALTHY') r.atRisk++;
    const c = num(p.confidence_score);
    if (c != null && c < 70) r.lowConfidence++;
    if (p.reconciliation_status === 'UNEXPLAINED_VARIANCE') r.sapDifferences++;
    const cost = num(p.unit_cost);
    if (cost == null) r.unpriced++;
    else r.stockValue += cost * Math.max(0, num(p.on_hand_qty) ?? 0);
  }
  for (const c of cases) if (c.location_id) row(c.location_id).openCases++;
  for (const p of prs) {
    const r = row(p.store_id);
    r.awaitingApproval++;
    r.awaitingApprovalValue += num(p.estimated_total_price) ?? 0;
  }
  return [...by.values()].sort((a, b) => b.critical - a.critical || b.atRisk - a.atRisk || a.store_name.localeCompare(b.store_name));
}

export interface ReplenishmentPerformance {
  days: number;
  alerts: number;
  actedOn: number;
  dismissed: number;
  stillOpen: number;
  /** Share of alerts turned into a requisition or transfer. */
  actionRatePct: number | null;
  /** Median hours from alert to requisition. */
  medianHoursToAction: number | null;
  requisitionsInSap: number;
  sapRejected: number;
  valueOrdered: number;
}

export async function fetchReplenishmentPerformance(days = 30): Promise<ReplenishmentPerformance> {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const [alerts, prs] = await Promise.all([
    fetchAllRows<any>((from, to) => supabase.from('reorder_alerts')
      .select('id, status, generated_at').gte('generated_at', since).range(from, to) as any),
    fetchAllRows<any>((from, to) => supabase.from('staged_prs')
      .select('alert_id, status, created_at, estimated_total_price').gte('created_at', since).range(from, to) as any),
  ]);
  const alertAt = new Map(alerts.map((a) => [a.id, Date.parse(a.generated_at)]));
  const hours = prs
    .filter((p) => p.alert_id && alertAt.has(p.alert_id))
    .map((p) => (Date.parse(p.created_at) - alertAt.get(p.alert_id)!) / 3600_000)
    .filter((h) => h >= 0)
    .sort((a, b) => a - b);
  const actedOn = alerts.filter((a) => a.status === 'staged' || a.status === 'executed').length;
  const dismissed = alerts.filter((a) => a.status === 'dismissed').length;
  // Raised in SAP by a buyer (level 1) or created in SAP by SmartStock (level 2).
  const inSap = prs.filter((p) => ['raised_in_sap', 'submitted_to_erp', 'erp_accepted', 'completed'].includes(p.status));
  return {
    days,
    alerts: alerts.length,
    actedOn,
    dismissed,
    stillOpen: alerts.filter((a) => a.status === 'open' || a.status === 'acknowledged').length,
    actionRatePct: alerts.length ? (actedOn / alerts.length) * 100 : null,
    medianHoursToAction: hours.length ? hours[Math.floor(hours.length / 2)] : null,
    requisitionsInSap: inSap.length,
    sapRejected: prs.filter((p) => p.status === 'erp_rejected').length,
    valueOrdered: inSap.reduce((s, p) => s + (num(p.estimated_total_price) ?? 0), 0),
  };
}

export interface VendorPerformance {
  vendor_id: string;
  vendor_name: string;
  vendor_code: string;
  deliveries: number;
  onTimePct: number | null;
  avgDriftDays: number | null;
}

/** Delivery performance from goods receipts matched to purchase orders (lead_time_actuals). */
export async function fetchVendorPerformance(days = 90): Promise<VendorPerformance[]> {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const rows = await fetchAllRows<any>((from, to) => supabase.from('lead_time_actuals')
    .select('vendor_id, on_time, drift_days, vendor_master(vendor_name, vendor_code)')
    .gte('created_at', since).range(from, to) as any);
  const by = new Map<string, { v: VendorPerformance; onTime: number; known: number; drift: number; driftN: number }>();
  for (const r of rows) {
    if (!r.vendor_id) continue;
    let e = by.get(r.vendor_id);
    if (!e) {
      e = { v: { vendor_id: r.vendor_id, vendor_name: r.vendor_master?.vendor_name ?? r.vendor_id, vendor_code: r.vendor_master?.vendor_code ?? '', deliveries: 0, onTimePct: null, avgDriftDays: null }, onTime: 0, known: 0, drift: 0, driftN: 0 };
      by.set(r.vendor_id, e);
    }
    e.v.deliveries++;
    if (r.on_time != null) { e.known++; if (r.on_time) e.onTime++; }
    const d = num(r.drift_days);
    if (d != null) { e.drift += d; e.driftN++; }
  }
  return [...by.values()].map((e) => ({
    ...e.v,
    onTimePct: e.known ? (e.onTime / e.known) * 100 : null,
    avgDriftDays: e.driftN ? e.drift / e.driftN : null,
  })).sort((a, b) => (a.onTimePct ?? 101) - (b.onTimePct ?? 101));
}

export interface CountStats {
  days: number;
  counts: number;
  itemsCounted: number;
  withVariance: number;
  variancePct: number | null;
  /** System said stock, the shelf had none. */
  ghostStock: number;
  varianceValue: number;
}

export async function fetchCountStats(storeId: string | null, days = 7): Promise<CountStats> {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const rows = await fetchAllRows<any>((from, to) => {
    let q = supabase.from('physical_counts')
      .select('material_id, store_id, physical_qty, system_qty, variance, material_master(standard_price)')
      .gte('counted_at', since).range(from, to);
    if (storeId) q = q.eq('store_id', storeId);
    return q as any;
  });
  const variance = (r: any) => num(r.variance) ?? ((num(r.physical_qty) ?? 0) - (num(r.system_qty) ?? 0));
  const withVar = rows.filter((r) => Math.abs(variance(r)) > 1e-9);
  return {
    days,
    counts: rows.length,
    itemsCounted: new Set(rows.map((r) => `${r.store_id}|${r.material_id}`)).size,
    withVariance: withVar.length,
    variancePct: rows.length ? (withVar.length / rows.length) * 100 : null,
    ghostStock: rows.filter((r) => (num(r.system_qty) ?? 0) > 0 && (num(r.physical_qty) ?? 0) === 0).length,
    varianceValue: withVar.reduce((s, r) => s + Math.abs(variance(r)) * (num(r.material_master?.standard_price) ?? 0), 0),
  };
}

export interface ExpiryStats {
  batchesExpiringWeek: number;
  qtyExpiringWeek: number;
  valueExpiringWeek: number;
  expiredOnHand: number;
  expiredValue: number;
  unpriced: number;
}

/** Batches with stock left, from inventory_batches (filled by goods receipts with batch data). */
export async function fetchExpiryStats(storeId: string | null): Promise<ExpiryStats> {
  const today = new Date().toISOString().slice(0, 10);
  const week = new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10);
  const rows = await fetchAllRows<any>((from, to) => {
    let q = supabase.from('inventory_batches')
      .select('expiry_date, remaining_qty, material_master(standard_price)')
      .gt('remaining_qty', 0).lte('expiry_date', week).range(from, to);
    if (storeId) q = q.eq('store_id', storeId);
    return q as any;
  });
  const s: ExpiryStats = { batchesExpiringWeek: 0, qtyExpiringWeek: 0, valueExpiringWeek: 0, expiredOnHand: 0, expiredValue: 0, unpriced: 0 };
  for (const r of rows) {
    const q = num(r.remaining_qty) ?? 0;
    const price = num(r.material_master?.standard_price);
    if (price == null) s.unpriced++;
    if (r.expiry_date < today) { s.expiredOnHand += q; s.expiredValue += q * (price ?? 0); }
    else { s.batchesExpiringWeek++; s.qtyExpiringWeek += q; s.valueExpiringWeek += q * (price ?? 0); }
  }
  return s;
}

export interface ForecastQuality {
  /** Item forecasts measured against actual sales. */
  measured: number;
  /** Median weighted absolute percentage error of measured forecasts. */
  medianWapePct: number | null;
  /** Mean bias; positive means the forecast was too high. */
  meanBiasPct: number | null;
  /** Forecasts the engines will not trust for automatic reordering. */
  drifted: number;
}

/** From forecast-evaluation's comparison of matured forecasts with actual sales. */
export async function fetchForecastQuality(days = 30): Promise<ForecastQuality> {
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  const read = (column: 'live_status' | 'status') => fetchAllRows<any>((from, to) => supabase.from('forecast_accuracy')
    .select(`wape, bias, ${column}`).gte('evaluation_date', since).in(column, ['MEASURED', 'DRIFT']).range(from, to) as any, 50_000)
    .then((found) => found.map((r) => ({ ...r, verdict: r[column] })));
  // The web app publishes on merge; the database is updated separately. Until
  // migration 0980 is applied there is no live_status, so read the old column.
  const rows = await read('live_status').catch((e) => {
    if (!String(e?.message).includes('live_status')) throw e;
    return read('status');
  });
  const wapes = rows.map((r) => num(r.wape)).filter((v): v is number => v != null).sort((a, b) => a - b);
  const biases = rows.map((r) => num(r.bias)).filter((v): v is number => v != null);
  return {
    measured: rows.length,
    medianWapePct: wapes.length ? wapes[Math.floor(wapes.length / 2)] * 100 : null,
    meanBiasPct: biases.length ? (biases.reduce((s, v) => s + v, 0) / biases.length) * 100 : null,
    drifted: rows.filter((r) => r.verdict === 'DRIFT').length,
  };
}

/** Share of SAP comparisons that matched, per store, from the reconciliation engine. */
export async function fetchSapMatchByStore(days = 7): Promise<Map<string, { checks: number; matchPct: number }>> {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const rows = await fetchAllRows<any>((from, to) => supabase.from('inventory_reconciliations')
    .select('location_id, status').gte('created_at', since).range(from, to) as any, 50_000);
  const by = new Map<string, { checks: number; ok: number }>();
  for (const r of rows) {
    const e = by.get(r.location_id) ?? { checks: 0, ok: 0 };
    e.checks++;
    if (r.status === 'MATCHED' || r.status === 'EXPLAINED_VARIANCE') e.ok++;
    by.set(r.location_id, e);
  }
  return new Map([...by].map(([k, v]) => [k, { checks: v.checks, matchPct: (v.ok / v.checks) * 100 }]));
}

export interface CaseMixRow { case_type: string; raised: number; open: number; resolved: number; exposure: number }

/** What kind of stock problems were raised in the period, and how many are closed. */
export async function fetchCaseMix(days = 30): Promise<CaseMixRow[]> {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const rows = await fetchAllRows<any>((from, to) => supabase.from('operational_cases')
    .select('case_type, status, financial_exposure').gte('detected_at', since).range(from, to) as any, 50_000);
  const by = new Map<string, CaseMixRow>();
  for (const r of rows) {
    const e = by.get(r.case_type) ?? { case_type: r.case_type, raised: 0, open: 0, resolved: 0, exposure: 0 };
    e.raised++;
    if (OPEN_STATUSES.includes(r.status)) { e.open++; e.exposure += num(r.financial_exposure) ?? 0; }
    if (['RESOLVED', 'APPROVED'].includes(r.status)) e.resolved++;
    by.set(r.case_type, e);
  }
  return [...by.values()].sort((a, b) => b.raised - a.raised);
}

/** Waste over `days` per store, and items with nothing left right now. */
export async function fetchWasteAndGaps(days = 30): Promise<{ stores: Map<string, WasteRow & { empty: number; items: number }> }> {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const [events, undos, materials, positions] = await Promise.all([
    fetchAllRows<any>((from, to) => supabase.from('inventory_events').select('id, location_id, material_id, quantity_delta')
      .in('event_type', ['DAMAGE', 'EXPIRY']).gte('business_timestamp', since).order('id').range(from, to) as any, 50_000),
    fetchAllRows<any>((from, to) => supabase.from('inventory_events').select('reference_id')
      .eq('reference_type', 'DAMAGE_UNDO').gte('business_timestamp', since).order('id').range(from, to) as any, 50_000),
    fetchAllRows<any>((from, to) => supabase.from('material_master').select('id, standard_price').order('id').range(from, to) as any, 50_000),
    fetchAllRows<any>((from, to) => supabase.from('inventory_position').select('location_id, estimated_on_hand').order('location_id').order('material_id').range(from, to) as any, 100_000),
  ]);
  const price = new Map<string, number>(materials.flatMap((m) => (m.standard_price == null ? [] : [[m.id, Number(m.standard_price)]])));
  const waste = wasteByStore(events, new Set(undos.map((u) => u.reference_id)), price);
  const out = new Map<string, WasteRow & { empty: number; items: number }>();
  for (const p of positions) {
    const row = out.get(p.location_id) ?? { ...(waste.get(p.location_id) ?? { units: 0, value: 0, unpriced: 0 }), empty: 0, items: 0 };
    row.items++;
    if (Number(p.estimated_on_hand) <= 0) row.empty++;
    out.set(p.location_id, row);
  }
  return { stores: out };
}
