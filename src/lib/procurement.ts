'use client';

// /src/lib/procurement.ts
// Reorder alerts and staged requisitions, read live and changed only through
// the procurement-actions / erp-emergency-po Edge Functions (role-checked
// server-side).

import { supabase } from '@/lib/supabase';
import { invokeFunction } from '@/lib/operations';
import { fetchAllRows, num } from '@/lib/live';

export interface AlertRow {
  id: string;
  store_id: string;
  material_id: string;
  alert_type: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  current_stock: number | null;
  uom: string | null;
  safety_stock: number | null;
  reorder_point: number | null;
  runout_days: number | null;
  recommended_qty: number | null;
  recommended_method: string | null;
  recommended_source_store_id: string | null;
  inbound_qty: number | null;
  status: string;
  staged_pr_id: string | null;
  blocked_reason: string | null;
  confidence_score: number | null;
  forecast_explanation: Record<string, any> | null;
  data_quality: Record<string, string> | null;
  generated_at: string;
  material_master: { sku: string; description: string | null; standard_price: number | null } | null;
  stores: { name: string } | null;
}

export const ALERT_TYPE_LABEL: Record<string, string> = {
  CRITICAL_RISK: 'At or below safety stock',
  REPLENISHMENT_NEEDED: 'Below reorder point',
  STOCKOUT_IMMIMENT: 'Runs out within lead time',
  EXPIRY_RISK: 'Expiry risk',
};

export async function fetchAlerts(storeId: string | null, statuses = ['open', 'acknowledged', 'staged']): Promise<AlertRow[]> {
  const rows = await fetchAllRows<AlertRow>((from, to) => {
    let q = supabase
      .from('reorder_alerts')
      .select('id, store_id, material_id, alert_type, severity, current_stock, uom, safety_stock, reorder_point, runout_days, recommended_qty, recommended_method, recommended_source_store_id, inbound_qty, status, staged_pr_id, blocked_reason, confidence_score, forecast_explanation, data_quality, generated_at, material_master(sku, description, standard_price), stores!reorder_alerts_store_id_fkey(name)')
      .in('status', statuses)
      .order('generated_at', { ascending: false })
      .range(from, to);
    if (storeId) q = q.eq('store_id', storeId);
    return q as any;
  });
  return rows.map((r) => ({
    ...r,
    current_stock: num(r.current_stock),
    safety_stock: num(r.safety_stock),
    reorder_point: num(r.reorder_point),
    runout_days: num(r.runout_days),
    recommended_qty: num(r.recommended_qty),
    inbound_qty: num(r.inbound_qty),
    confidence_score: num(r.confidence_score),
  }));
}

const SEV: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
export function sortAlerts(rows: AlertRow[]): AlertRow[] {
  return [...rows].sort((a, b) =>
    (SEV[a.severity] ?? 9) - (SEV[b.severity] ?? 9) || (a.runout_days ?? Infinity) - (b.runout_days ?? Infinity));
}

export interface StagedPrRow {
  id: string;
  store_id: string;
  material_id: string | null;
  sku: string | null;
  description: string | null;
  qty_requested: number | null;
  qty_rounded: number | null;
  uom: string | null;
  estimated_unit_price: number | null;
  estimated_total_price: number | null;
  currency: string | null;
  fulfillment_method: string | null;
  status: string;
  execution_mode: string | null;
  urgency_reason: string | null;
  erp_pr_number: string | null;
  erp_po_number: string | null;
  erp_document_status: string | null;
  created_at: string;
  approved_at: string | null;
  submitted_at: string | null;
  vendor_master: { vendor_code: string; vendor_name: string } | null;
  stores: { name: string } | null;
  source: { name: string } | null;
}

export const PR_STATUS_LABEL: Record<string, string> = {
  staged: 'Awaiting approval',
  manager_review: 'In review',
  approved: 'Approved – waiting for SAP batch',
  approved_transfer: 'Transfer approved – tasks created',
  submitted_to_erp: 'Sent to SAP',
  erp_accepted: 'Accepted by SAP',
  erp_rejected: 'Rejected by SAP',
  rejected: 'Rejected',
  completed: 'PO created',
};

export async function fetchStagedPrs(storeId: string | null, sinceDays = 30): Promise<StagedPrRow[]> {
  const since = new Date(Date.now() - sinceDays * 86400_000).toISOString();
  const rows = await fetchAllRows<StagedPrRow>((from, to) => {
    let q = supabase
      .from('staged_prs')
      .select('id, store_id, material_id, sku, description, qty_requested, qty_rounded, uom, estimated_unit_price, estimated_total_price, currency, fulfillment_method, status, execution_mode, urgency_reason, erp_pr_number, erp_po_number, erp_document_status, created_at, approved_at, submitted_at, vendor_master(vendor_code, vendor_name), stores!staged_prs_store_id_fkey(name), source:stores!staged_prs_source_store_id_fkey(name)')
      .or(`created_at.gte.${since},status.in.(staged,manager_review,approved)`)
      .order('created_at', { ascending: false })
      .range(from, to);
    if (storeId) q = q.eq('store_id', storeId);
    return q as any;
  });
  return rows.map((r) => ({
    ...r,
    qty_requested: num(r.qty_requested),
    qty_rounded: num(r.qty_rounded),
    estimated_unit_price: num(r.estimated_unit_price),
    estimated_total_price: num(r.estimated_total_price),
  }));
}

export const procurementAction = (body: Record<string, unknown>) => invokeFunction<{ status?: string; error?: string; staged_pr_id?: string }>('procurement-actions', body);

export const emergencyPo = (stagedPrId: string, justification: string) =>
  invokeFunction<{ status?: string; erp_po_number?: string; error?: string }>('erp-emergency-po', {
    staged_pr_id: stagedPrId,
    business_justification: justification,
  });

/** Mirrors the server-side role sets in _shared/security/require-auth.ts. */
export const PROCUREMENT_MANAGER_ROLES = new Set([
  'store_manager', 'district_manager', 'regional_manager', 'system_admin', 'tenant_admin', 'admin',
]);
export const PROCUREMENT_PLANNER_ROLES = new Set([...PROCUREMENT_MANAGER_ROLES, 'buyer', 'supply_chain']);

export const prStatusLabel = (p: Pick<StagedPrRow, 'status' | 'fulfillment_method'>) =>
  p.fulfillment_method === 'STO' && p.status === 'approved' ? PR_STATUS_LABEL.approved_transfer : (PR_STATUS_LABEL[p.status] ?? p.status);

export interface VendorTerms {
  vendor_code: string;
  vendor_name: string;
  currency: string | null;
  min_order_qty: number | null;
  rounding_value: number | null;
  planned_delivery_days: number | null;
  contract_net_price: number | null;
}

/** The primary purchasing-info record the requisition would use, or null. */
export async function fetchVendorTerms(materialId: string): Promise<VendorTerms | null> {
  const { data, error } = await supabase
    .from('material_vendor_link')
    .select('min_order_qty, rounding_value, planned_delivery_days, contract_net_price, vendor_master:vendor_id(vendor_code, vendor_name, currency)')
    .eq('material_id', materialId).eq('is_active', true).eq('is_primary_vendor', true)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const v = (data as any).vendor_master ?? {};
  return {
    vendor_code: v.vendor_code, vendor_name: v.vendor_name, currency: v.currency ?? null,
    min_order_qty: num(data.min_order_qty), rounding_value: num(data.rounding_value),
    planned_delivery_days: num(data.planned_delivery_days), contract_net_price: num(data.contract_net_price),
  };
}

/** Same rounding as the server's ProcurementGenerator.applyRounding. */
export function roundOrderQty(qty: number, rounding: number | null, moq: number | null): number {
  const step = rounding != null && rounding > 0 ? rounding : 1;
  const r = Math.round(Math.ceil(qty / step - 1e-9) * step * 1000) / 1000;
  const m = moq != null && moq > 0 ? Math.round(Math.ceil(moq / step - 1e-9) * step * 1000) / 1000 : 0;
  return Math.max(r, m);
}
