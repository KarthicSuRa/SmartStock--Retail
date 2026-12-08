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
  raised_by: string | null;
  raised_at: string | null;
  sap_reference: string | null;
  vendor_master: { vendor_code: string; vendor_name: string } | null;
  stores: { name: string; sap_plant_code: string | null } | null;
  source: { name: string } | null;
  material_master: { erp_material_number: string | null } | null;
  alert: { runout_days: number | null; generated_at: string } | null;
}

export const PR_STATUS_LABEL: Record<string, string> = {
  staged: 'Awaiting approval',
  manager_review: 'In review',
  approved: 'Approved',
  raised_in_sap: 'Raised in SAP',
  approved_transfer: 'Transfer approved – tasks created',
  submitted_to_erp: 'Sent to SAP',
  erp_accepted: 'Accepted by SAP',
  erp_rejected: 'Rejected by SAP',
  rejected: 'Rejected',
  completed: 'Received',
};

export async function fetchStagedPrs(storeId: string | null, sinceDays = 30): Promise<StagedPrRow[]> {
  const since = new Date(Date.now() - sinceDays * 86400_000).toISOString();
  const rows = await fetchAllRows<StagedPrRow>((from, to) => {
    let q = supabase
      .from('staged_prs')
      .select('id, store_id, material_id, sku, description, qty_requested, qty_rounded, uom, estimated_unit_price, estimated_total_price, currency, fulfillment_method, status, execution_mode, urgency_reason, erp_pr_number, erp_po_number, erp_document_status, created_at, approved_at, submitted_at, raised_by, raised_at, sap_reference, vendor_master(vendor_code, vendor_name), stores!staged_prs_store_id_fkey(name, sap_plant_code), source:stores!staged_prs_source_store_id_fkey(name), material_master(erp_material_number), alert:reorder_alerts!staged_prs_alert_id_fkey(runout_days, generated_at)')
      .or(`created_at.gte.${since},status.in.(staged,manager_review,approved,raised_in_sap)`)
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

/** Marks an approved requisition as raised in SAP by hand (purchasing level 1). */
export const markRaisedInSap = (stagedPrId: string, sapReference?: string) =>
  invokeFunction<{ status?: string; error?: string }>('procurement-actions', {
    action: 'mark_raised',
    staged_pr_id: stagedPrId,
    sap_reference: sapReference?.trim() || undefined,
  });

/** Level 2: releases an approval made before the switch to SAP requisitions (a manager confirms it was not raised by hand). */
export const releaseToSap = (stagedPrId: string) =>
  invokeFunction<{ status?: string; note?: string; error?: string }>('procurement-actions', {
    action: 'release_to_sap',
    staged_pr_id: stagedPrId,
    confirm_not_raised: true,
  });

/** Response of erp-emergency-po (an urgent purchase requisition, never a purchase order). */
export interface UrgentRequisitionResult {
  status: 'staged' | 'sent' | 'paused';
  staged_pr_id: string;
  erp_pr_number?: string;
  note?: string;
  error?: string;
}

export const emergencyPo = (stagedPrId: string, justification: string) =>
  invokeFunction<UrgentRequisitionResult>('erp-emergency-po', {
    staged_pr_id: stagedPrId,
    business_justification: justification,
  });

/** Toast text for an urgent requisition result. */
export function urgentRequisitionMessage(r: UrgentRequisitionResult | null | undefined): { title: string; description?: string } {
  if (r?.status === 'sent') return { title: 'Urgent requisition sent to SAP', description: r.erp_pr_number ? `SAP requisition ${r.erp_pr_number}` : r.note };
  if (r?.status === 'paused') return { title: 'Urgent requisition staged', description: r.note ?? 'Sending to SAP is paused by an administrator.' };
  return { title: 'Urgent requisition approved', description: r?.note ?? 'Raise it in SAP and mark it Raised.' };
}

export type PurchasingMode = 'RECOMMEND' | 'SAP_REQUISITIONS';
export interface PurchasingSettings { mode: PurchasingMode; changed_at: string | null; reason: string | null }

export const PURCHASING_MODE_LABEL: Record<PurchasingMode, string> = {
  RECOMMEND: 'Level 1: Recommend',
  SAP_REQUISITIONS: 'Level 2: SAP requisitions',
};

/** The tenant's purchasing level. No row means level 1. */
export async function fetchPurchasingSettings(): Promise<PurchasingSettings> {
  const { data, error } = await supabase.from('purchasing_settings').select('mode, changed_at, reason').maybeSingle();
  if (error) throw new Error(error.message);
  return data
    ? { mode: data.mode === 'SAP_REQUISITIONS' ? 'SAP_REQUISITIONS' : 'RECOMMEND', changed_at: data.changed_at ?? null, reason: data.reason ?? null }
    : { mode: 'RECOMMEND', changed_at: null, reason: null };
}

export async function setPurchasingMode(mode: PurchasingMode, reason: string): Promise<string | null> {
  const { error } = await supabase.rpc('set_purchasing_mode', { p_mode: mode, p_reason: reason });
  return error ? error.message : null;
}

/** Needed-by: the day the item runs out, per the alert that produced the requisition. */
export function neededByDate(p: Pick<StagedPrRow, 'alert'>): string {
  const a = p.alert;
  if (!a || a.runout_days == null || !Number.isFinite(Number(a.runout_days))) return '';
  return new Date(Date.parse(a.generated_at) + Number(a.runout_days) * 86_400_000).toISOString().slice(0, 10);
}

/** Rows of the "approved requisitions" CSV a buyer works from in SAP. */
export function approvedRequisitionCsvRows(rows: StagedPrRow[]): Record<string, unknown>[] {
  return rows.map((p) => ({
    plant: p.stores?.sap_plant_code ?? '',
    store: p.stores?.name ?? '',
    sku: p.sku ?? '',
    sap_material: p.material_master?.erp_material_number ?? '',
    description: p.description ?? '',
    quantity: p.qty_rounded ?? p.qty_requested ?? '',
    unit: p.uom ?? '',
    vendor: p.vendor_master ? `${p.vendor_master.vendor_name} (${p.vendor_master.vendor_code})` : '',
    needed_by: neededByDate(p),
    smartstock_reference: p.id,
  }));
}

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
