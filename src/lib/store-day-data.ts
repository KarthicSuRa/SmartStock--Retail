// Reads for the morning list, price reductions and empty-shelf reports.

import { supabase } from '@/lib/supabase';
import { must, fetchAllRows, num } from '@/lib/live';
import { missedUnits, suggestReduction, type Reduction } from '@/lib/store-day';

async function salesPerDay(): Promise<Map<string, number>> {
  const rows = await fetchAllRows<any>((from, to) => supabase.from('sales_velocity')
    .select('store_id, material_id, forecast_velocity_daily').order('calculated_at', { ascending: false }).range(from, to) as any, 50_000);
  const out = new Map<string, number>();
  for (const r of rows) {
    const key = `${r.store_id}|${r.material_id}`;
    if (!out.has(key)) out.set(key, num(r.forecast_velocity_daily) ?? 0);
  }
  return out;
}

export interface ExpiringBatch extends Reduction { id: string; sku: string; name: string; expiry: string; daysLeft: number; remaining: number }

export async function fetchReductions(storeId: string): Promise<ExpiringBatch[]> {
  const today = new Date(new Date().toISOString().slice(0, 10)).getTime();
  const [batches, rate] = await Promise.all([
    supabase.from('inventory_batches').select('id, material_id, expiry_date, remaining_qty, material_master(sku, description)')
      .eq('store_id', storeId).eq('status', 'active').gt('remaining_qty', 0)
      .lte('expiry_date', new Date(today + 6 * 86_400_000).toISOString().slice(0, 10)).order('expiry_date').limit(200),
    salesPerDay(),
  ]);
  return (must(batches) as any[]).flatMap((b) => {
    const daysLeft = Math.round((Date.parse(b.expiry_date) - today) / 86_400_000);
    const remaining = num(b.remaining_qty) ?? 0;
    const r = suggestReduction(remaining, daysLeft, rate.get(`${storeId}|${b.material_id}`) ?? 0);
    return r ? [{ ...r, id: b.id, sku: b.material_master?.sku ?? '—', name: b.material_master?.description ?? '—', expiry: b.expiry_date, daysLeft, remaining }] : [];
  });
}

export interface ShelfReports { reports: number; units: number; value: number }

/** Empty-shelf reports of the last `days`, per plant code. */
export async function fetchShelfReports(days = 30): Promise<Map<string, ShelfReports>> {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const [tasks, stores, materials, rate] = await Promise.all([
    fetchAllRows<any>((from, to) => supabase.from('store_tasks').select('plant_code, sku, created_at, completed_at, status')
      .like('title', 'Shelf empty:%').neq('status', 'cancelled').gte('created_at', since).order('created_at').range(from, to) as any),
    supabase.from('stores').select('id, sap_plant_code'),
    fetchAllRows<any>((from, to) => supabase.from('material_master').select('id, sku, standard_price').order('id').range(from, to) as any, 50_000),
    salesPerDay(),
  ]);
  const storeOf = new Map((must(stores) as any[]).map((s) => [s.sap_plant_code, s.id]));
  const item = new Map(materials.map((m) => [m.sku, m]));
  const out = new Map<string, ShelfReports>();
  for (const t of tasks) {
    const row = out.get(t.plant_code) ?? { reports: 0, units: 0, value: 0 };
    const m = item.get(t.sku);
    const units = m ? missedUnits(t.created_at, t.completed_at, rate.get(`${storeOf.get(t.plant_code)}|${m.id}`) ?? 0) : 0;
    row.reports++;
    row.units += units;
    row.value += units * (num(m?.standard_price) ?? 0);
    out.set(t.plant_code, row);
  }
  return out;
}

export interface MorningList { emptyShelves: string[]; deliveries: string[]; countsToApprove: number; ordersToApprove: number; reductions: ExpiringBatch[] }

export async function fetchMorningList(storeId: string): Promise<MorningList> {
  const store = must(await supabase.from('stores').select('sap_plant_code').eq('id', storeId).maybeSingle()) as { sap_plant_code: string };
  const [shelves, due, counts, orders, reductions] = await Promise.all([
    supabase.from('store_tasks').select('title').eq('plant_code', store.sap_plant_code).like('title', 'Shelf empty:%')
      .in('status', ['open', 'in_progress']).order('created_at').limit(50),
    supabase.from('staged_prs').select('description, sku, qty_rounded, uom').eq('store_id', storeId).eq('status', 'raised_in_sap').neq('fulfillment_method', 'STO').limit(50),
    supabase.from('operational_cases').select('id', { count: 'exact', head: true }).eq('location_id', storeId).eq('status', 'AWAITING_APPROVAL'),
    supabase.from('staged_prs').select('id', { count: 'exact', head: true }).eq('store_id', storeId).in('status', ['staged', 'manager_review']),
    fetchReductions(storeId),
  ]);
  if (counts.error || orders.error) throw new Error((counts.error ?? orders.error)!.message);
  return {
    emptyShelves: (must(shelves) as any[]).map((t) => t.title.replace('Shelf empty: ', '')),
    deliveries: (must(due) as any[]).map((d) => `${Number(d.qty_rounded)} ${d.uom ?? ''} ${d.description ?? d.sku}`),
    countsToApprove: counts.count ?? 0,
    ordersToApprove: orders.count ?? 0,
    reductions,
  };
}
