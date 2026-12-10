'use client';

// /src/app/(desktop)/reports/page.tsx
// SmartStock — Report centre. Every report is computed from live tables the
// user's tenant can read (row-level security, 0850); nothing is sample data.
// Values are at cost (unit_cost) where SmartStock holds no selling price.

import React, { useMemo, useRef, useState } from 'react';
import { BarChart2, Boxes, ClipboardCheck, FileBarChart, LineChart as LineIcon, ListChecks, RefreshCw, ShieldAlert, TrendingUp } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { ExportMenu } from '@/components/ui/ExportMenu';
import { BarChart, DonutChart, LineChart, STATUS_COLORS } from '@/components/ui/Charts';
import { PageHeader, RoleGuard } from '@/components/domain/RoleGuard';
import { ErrorBanner, Loading } from '@/components/ui/Live';
import { ExportColumn, ExportSheet } from '@/lib/export';
import { supabase } from '@/lib/supabase';
import { fetchAllRows, fetchPlanning, must, num, useLive, type PlanningRow } from '@/lib/live';
import { fetchDirectory, TASK_TYPE_LABEL } from '@/lib/tasks';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useI18n } from '@/lib/i18n';

type Row = Record<string, string | number>;

interface ReportDef {
  key: string;
  title: string;
  description: string;
  icon: React.ElementType;
  storeFilter: boolean;
}

const REPORTS: ReportDef[] = [
  { key: 'sales_trend', title: 'POS Sales Trend', description: 'Daily net POS sales and transaction count per store, last 14 days.', icon: TrendingUp, storeFilter: true },
  { key: 'category_perf', title: 'Category Stock & Demand', description: 'SKUs, stock value, daily demand value and days of cover per material group.', icon: BarChart2, storeFilter: true },
  { key: 'stock_position', title: 'Shelf vs Back-Store Stock Position', description: 'Shelf and back-store quantities per SKU with replenishment status.', icon: Boxes, storeFilter: true },
  { key: 'count_variance', title: 'Cycle Count Variance', description: 'Book vs counted quantity and value variance per count, last 30 days.', icon: ClipboardCheck, storeFilter: true },
  { key: 'task_completion', title: 'Employee Task Completion', description: 'Store tasks by employee and task type, last 14 days.', icon: ListChecks, storeFilter: true },
  { key: 'stockouts', title: 'Current Stockouts', description: 'Items with no available stock that still sell, with daily demand at cost and what is on order.', icon: LineIcon, storeFilter: true },
  { key: 'tx_errors', title: 'Transaction Success / Error Summary', description: 'Outcomes per module from the transaction log, last 30 days.', icon: ShieldAlert, storeFilter: false },
];

/** POS states that count as sales; returns are subtracted by transaction type. */
const SALE_STATES = ['COMPLETED', 'PARTIALLY_RETURNED', 'CORRECTED'];

interface StoreRef { id: string; name: string; plant: string | null }

const dayKey = (d: Date) => d.toISOString().slice(0, 10);
const lastDays = (n: number) => Array.from({ length: n }, (_, i) => dayKey(new Date(Date.now() - (n - 1 - i) * 86400_000)));
const dayLabel = (k: string) => new Date(`${k}T00:00:00Z`).toLocaleDateString(undefined, { day: '2-digit', month: 'short', timeZone: 'UTC' });
const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
const sinceIso = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();

interface Report { columns: ExportColumn<Row>[]; rows: Row[]; chart: React.ReactNode; summary: Row[]; note?: string }

const cols = (keys: [string, string][]): ExportColumn<Row>[] => keys.map(([k, h]) => ({ header: h, value: (r) => r[k] }));

async function buildReport(active: string, stores: StoreRef[], storeIds: string[]): Promise<Report> {
  const storeName = (id: string) => stores.find((s) => s.id === id)?.name ?? id.slice(0, 8);
  const plants = stores.filter((s) => storeIds.includes(s.id) && s.plant).map((s) => s.plant as string);
  const plantStore = (p: string) => stores.find((s) => s.plant === p)?.name ?? p;
  const planning = async (): Promise<PlanningRow[]> => {
    if (storeIds.length === 1) return fetchPlanning(storeIds[0]);
    const all = await fetchPlanning(null);
    return all.filter((r) => storeIds.includes(r.store_id));
  };

  switch (active) {
    case 'sales_trend': {
      const days = lastDays(14);
      const txs = await fetchAllRows<{ store_id: string; grand_total: number | null; completed_at: string | null; state: string; transaction_type: string | null }>((from, to) =>
        supabase.from('pos_transactions').select('store_id, grand_total, completed_at, state, transaction_type')
          .in('store_id', storeIds).gte('completed_at', `${days[0]}T00:00:00Z`).order('completed_at').range(from, to) as any);
      const counted = txs.filter((t) => t.completed_at && (SALE_STATES.includes(t.state) || t.transaction_type === 'RETURN'));
      const active = Array.from(new Set(counted.map((t) => t.store_id)));
      const sales = new Map<string, number>();
      const count = new Map<string, number>();
      for (const t of counted) {
        const k = `${t.store_id}|${t.completed_at!.slice(0, 10)}`;
        const amount = Math.abs(num(t.grand_total) ?? 0) * (t.transaction_type === 'RETURN' ? -1 : 1);
        sales.set(k, (sales.get(k) ?? 0) + amount);
        if (t.transaction_type !== 'RETURN') count.set(k, (count.get(k) ?? 0) + 1);
      }
      const rows = days.map((d) => {
        const r: Row = { date: d };
        let total = 0; let n = 0;
        for (const s of active) { const v = round(sales.get(`${s}|${d}`) ?? 0); r[s] = v; total += v; n += count.get(`${s}|${d}`) ?? 0; }
        r.total = round(total); r.tx = n; r.basket = n ? round(total / n) : 0;
        return r;
      });
      const labels = days.map(dayLabel);
      return {
        rows,
        columns: cols([['date', 'Date'], ...active.map((s) => [s, `${storeName(s)} (EUR)`] as [string, string]), ['total', 'Net sales (EUR)'], ['tx', 'Sales transactions'], ['basket', 'Avg basket (EUR)']]),
        chart: active.length === 0 ? null : (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div><h4 className="text-[11px] font-semibold text-[#475467] mb-1">Net sales per store (EUR)</h4><LineChart ariaLabel="Net sales per store" labels={labels} series={active.map((s) => ({ name: storeName(s), values: days.map((d) => round(sales.get(`${s}|${d}`) ?? 0)) }))} /></div>
            <div><h4 className="text-[11px] font-semibold text-[#475467] mb-1">Sales transactions per day</h4><LineChart ariaLabel="Sales transactions per day" labels={labels} series={[{ name: 'Transactions', values: rows.map((r) => r.tx as number) }]} /></div>
          </div>
        ),
        summary: [
          { metric: 'Net sales (EUR)', value: round(rows.reduce((a, r) => a + (r.total as number), 0)) },
          { metric: 'Sales transactions', value: rows.reduce((a, r) => a + (r.tx as number), 0) },
          { metric: 'Returns', value: counted.filter((t) => t.transaction_type === 'RETURN').length },
        ],
        note: active.length === 0 ? 'No POS transactions in the last 14 days for this selection. Sales appear once the POS connector sends transactions.' : 'Completed, partially returned and corrected sales; returns are subtracted.',
      };
    }
    case 'category_perf': {
      const rows0 = await planning();
      const groups = new Map<string, { skus: number; stock: number; demand: number; out: number }>();
      for (const r of rows0) {
        const g = r.material_group || 'Unassigned';
        const e = groups.get(g) ?? { skus: 0, stock: 0, demand: 0, out: 0 };
        const cost = r.unit_cost ?? 0;
        e.skus += 1;
        e.stock += Math.max(0, r.on_hand_qty ?? 0) * cost;
        e.demand += (r.forecast_velocity_daily ?? 0) * cost;
        if ((r.available_qty ?? 0) <= 0) e.out += 1;
        groups.set(g, e);
      }
      const rows = Array.from(groups, ([g, e]) => ({ group: g, skus: e.skus, out: e.out, stock: round(e.stock), demand: round(e.demand), cover: e.demand > 0 ? round(e.stock / e.demand, 1) : '—' } as Row))
        .sort((a, b) => (b.demand as number) - (a.demand as number));
      const top = rows.slice(0, 8);
      return {
        rows,
        columns: cols([['group', 'Material group'], ['skus', 'SKUs'], ['out', 'SKUs out of stock'], ['stock', 'Stock value at cost (EUR)'], ['demand', 'Daily demand at cost (EUR)'], ['cover', 'Days of cover']]),
        chart: rows.length === 0 ? null : (
          <div className="grid grid-cols-1 lg:grid-cols-5 gap-4">
            <div className="lg:col-span-3"><h4 className="text-[11px] font-semibold text-[#475467] mb-1">Top material groups by daily demand (EUR at cost)</h4><BarChart ariaLabel="Material groups by daily demand" labels={top.map((r) => String(r.group))} series={[{ name: 'Daily demand', values: top.map((r) => r.demand as number) }]} /></div>
            <div className="lg:col-span-2"><h4 className="text-[11px] font-semibold text-[#475467] mb-2">Stock value share</h4><DonutChart ariaLabel="Stock value share by material group" centerLabel="EUR stock" slices={top.map((r) => ({ name: String(r.group), value: r.stock as number }))} /></div>
          </div>
        ),
        summary: [
          { metric: 'Stock value at cost (EUR)', value: round(rows.reduce((a, r) => a + (r.stock as number), 0)) },
          { metric: 'Daily demand at cost (EUR)', value: round(rows.reduce((a, r) => a + (r.demand as number), 0)) },
          { metric: 'SKUs', value: rows0.length },
        ],
        note: 'Demand is the forecast daily velocity; values are at cost because SmartStock holds no selling prices.',
      };
    }
    case 'stock_position': {
      if (plants.length === 0) return { rows: [], columns: [], chart: null, summary: [], note: 'The selected store has no SAP plant code, so no shelf map can be matched.' };
      const map = await fetchAllRows<{ plant_code: string; sku: string; shelf_location: string | null; shelf_capacity: number | null; min_shelf_qty: number | null; bin_code: string | null; shelf_qty: number | null; backstore_qty: number | null; uom: string | null }>((from, to) =>
        supabase.from('sku_location_map').select('plant_code, sku, shelf_location, shelf_capacity, min_shelf_qty, bin_code, shelf_qty, backstore_qty, uom').in('plant_code', plants).order('sku').range(from, to) as any);
      const skus = Array.from(new Set(map.map((m) => m.sku)));
      const names = new Map<string, string>();
      for (let i = 0; i < skus.length; i += 200) {
        const part = must(await supabase.from('material_master').select('sku, description').in('sku', skus.slice(i, i + 200))) as { sku: string; description: string | null }[];
        part.forEach((p) => names.set(p.sku, p.description ?? ''));
      }
      const rows = map.map((m) => {
        const shelf = num(m.shelf_qty) ?? 0; const back = num(m.backstore_qty) ?? 0; const min = m.min_shelf_qty ?? 0;
        return { store: plantStore(m.plant_code), sku: m.sku, desc: names.get(m.sku) ?? '', loc: m.shelf_location ?? '—', shelf, cap: m.shelf_capacity ?? '—', min, bin: m.bin_code ?? '—', back, status: shelf < min ? (back > 0 ? 'Replenish shelf' : 'Back-store empty') : 'OK' } as Row;
      });
      const attention = rows.filter((r) => r.status !== 'OK').slice(0, 10);
      const top = attention.length ? attention : rows.slice(0, 10);
      return {
        rows,
        columns: cols([['store', 'Store'], ['sku', 'SKU'], ['desc', 'Description'], ['loc', 'Shelf location'], ['shelf', 'Shelf qty'], ['cap', 'Shelf cap'], ['min', 'Min shelf'], ['bin', 'Back-store bin'], ['back', 'Back-store qty'], ['status', 'Status']]),
        chart: rows.length === 0 ? null : (<div><h4 className="text-[11px] font-semibold text-[#475467] mb-1">Shelf vs back-store quantity ({attention.length ? 'SKUs needing attention' : 'first 10 SKUs'})</h4><BarChart ariaLabel="Shelf versus back-store quantity" labels={top.map((r) => String(r.desc || r.sku))} series={[{ name: 'Shelf', values: top.map((r) => r.shelf as number) }, { name: 'Back-store', values: top.map((r) => r.back as number) }]} /></div>),
        summary: ['OK', 'Replenish shelf', 'Back-store empty'].map((s) => ({ metric: s, value: rows.filter((r) => r.status === s).length })),
        note: rows.length === 0 ? 'No shelf map yet for this store. Set it up under Back-store.' : undefined,
      };
    }
    case 'count_variance': {
      const counts = await fetchAllRows<{ id: string; store_id: string; material_id: string; counted_at: string; physical_qty: number; system_qty: number | null; variance: number | null; count_method: string | null; material_master: { sku: string; description: string | null } | null }>((from, to) =>
        supabase.from('physical_counts').select('id, store_id, material_id, counted_at, physical_qty, system_qty, variance, count_method, material_master(sku, description)')
          .in('store_id', storeIds).gte('counted_at', sinceIso(30)).order('counted_at', { ascending: false }).range(from, to) as any);
      const cost = new Map((await planning()).map((p) => [`${p.store_id}|${p.material_id}`, p.unit_cost ?? 0]));
      const rows = counts.map((c) => {
        const book = num(c.system_qty); const counted = num(c.physical_qty) ?? 0;
        const v = num(c.variance) ?? (book == null ? 0 : counted - book);
        return { date: c.counted_at.slice(0, 10), store: storeName(c.store_id), sku: c.material_master?.sku ?? '', desc: c.material_master?.description ?? '', book: book ?? '—', counted, varQty: v, varPct: book ? round((v / book) * 100, 1) : '—', varValue: round(v * (cost.get(`${c.store_id}|${c.material_id}`) ?? 0)), method: c.count_method ?? '' } as Row;
      });
      const top = [...rows].filter((r) => r.varValue !== 0).sort((a, b) => Math.abs(b.varValue as number) - Math.abs(a.varValue as number)).slice(0, 12);
      return {
        rows,
        columns: cols([['date', 'Counted'], ['store', 'Store'], ['sku', 'SKU'], ['desc', 'Description'], ['book', 'Book qty'], ['counted', 'Counted qty'], ['varQty', 'Variance qty'], ['varPct', 'Variance %'], ['varValue', 'Variance value at cost (EUR)'], ['method', 'Method']]),
        chart: top.length === 0 ? null : (<div><h4 className="text-[11px] font-semibold text-[#475467] mb-1">Largest variances by value at cost (EUR)</h4><BarChart ariaLabel="Count variance value" labels={top.map((r) => String(r.desc || r.sku))} series={[{ name: '|Variance| EUR', values: top.map((r) => Math.abs(r.varValue as number)) }]} /></div>),
        summary: [
          { metric: 'Counts', value: rows.length },
          { metric: 'Counts with variance', value: rows.filter((r) => r.varQty !== 0).length },
          { metric: 'Net variance at cost (EUR)', value: round(rows.reduce((a, r) => a + (r.varValue as number), 0)) },
        ],
      };
    }
    case 'task_completion': {
      if (plants.length === 0) return { rows: [], columns: [], chart: null, summary: [], note: 'The selected store has no SAP plant code, so its tasks cannot be matched.' };
      const [tasks, people] = await Promise.all([
        fetchAllRows<{ plant_code: string; task_type: string; status: string; assignee_id: string | null }>((from, to) =>
          supabase.from('store_tasks').select('plant_code, task_type, status, assignee_id').in('plant_code', plants).neq('status', 'cancelled')
            .gte('task_date', lastDays(14)[0]).range(from, to) as any),
        fetchDirectory().catch(() => []),
      ]);
      const who = (id: string | null) => (id ? people.find((p) => p.user_id === id)?.display_name ?? 'Unknown user' : 'Unassigned');
      const keys = Array.from(new Set(tasks.map((t) => `${t.assignee_id ?? ''}|${t.plant_code}`)));
      const rows = keys.map((k) => {
        const [id, plant] = k.split('|');
        const mine = tasks.filter((t) => (t.assignee_id ?? '') === id && t.plant_code === plant);
        const done = mine.filter((t) => t.status === 'done').length;
        return { employee: who(id || null), store: plantStore(plant), assigned: mine.length, done, open: mine.length - done, pct: mine.length ? Math.round((done / mine.length) * 100) : 0 } as Row;
      }).sort((a, b) => (b.assigned as number) - (a.assigned as number));
      const byType = Object.keys(TASK_TYPE_LABEL).map((ty) => ({ name: TASK_TYPE_LABEL[ty], value: tasks.filter((x) => x.task_type === ty).length })).filter((x) => x.value > 0);
      return {
        rows,
        columns: cols([['employee', 'Employee'], ['store', 'Store'], ['assigned', 'Tasks'], ['done', 'Completed'], ['open', 'Open'], ['pct', 'Completion %']]),
        chart: rows.length === 0 ? null : (
          <div className="grid grid-cols-1 lg:grid-cols-5 gap-4">
            <div className="lg:col-span-3"><h4 className="text-[11px] font-semibold text-[#475467] mb-1">Tasks by employee</h4><BarChart ariaLabel="Tasks assigned and completed by employee" labels={rows.map((r) => String(r.employee))} series={[{ name: 'Tasks', values: rows.map((r) => r.assigned as number) }, { name: 'Completed', values: rows.map((r) => r.done as number) }]} /></div>
            <div className="lg:col-span-2"><h4 className="text-[11px] font-semibold text-[#475467] mb-2">Tasks by type</h4><DonutChart ariaLabel="Tasks by type" centerLabel="tasks" slices={byType} /></div>
          </div>
        ),
        summary: [{ metric: 'Tasks', value: tasks.length }, { metric: 'Completed', value: tasks.filter((x) => x.status === 'done').length }],
      };
    }
    case 'stockouts': {
      const out = (await planning()).filter((r) => (r.available_qty ?? 0) <= 0 && (r.forecast_velocity_daily ?? 0) > 0);
      const rows = out.map((r) => {
        const demand = r.forecast_velocity_daily ?? 0;
        const situation = (r.in_transit_qty ?? 0) > 0 ? 'Replenishment in transit' : (r.on_hand_qty ?? 0) > 0 ? 'Stock reserved, none available' : 'Nothing on order';
        return { store: r.store_name ?? storeName(r.store_id), sku: r.sku, desc: r.description ?? '', group: r.material_group ?? '', available: r.available_qty ?? 0, transit: r.in_transit_qty ?? 0, demand: round(demand, 2), lost: round(demand * (r.unit_cost ?? 0)), since: r.last_movement_at?.slice(0, 10) ?? '—', situation } as Row;
      }).sort((a, b) => (b.lost as number) - (a.lost as number));
      const bySituation = Array.from(new Set(rows.map((r) => String(r.situation)))).map((s) => ({ name: s, value: rows.filter((r) => r.situation === s).length }));
      return {
        rows,
        columns: cols([['store', 'Store'], ['sku', 'SKU'], ['desc', 'Description'], ['group', 'Material group'], ['available', 'Available'], ['transit', 'In transit'], ['demand', 'Daily demand (units)'], ['lost', 'Daily demand at cost (EUR)'], ['since', 'Last movement'], ['situation', 'Situation']]),
        chart: rows.length === 0 ? null : (<div><h4 className="text-[11px] font-semibold text-[#475467] mb-2">Stockouts by situation</h4><DonutChart ariaLabel="Stockouts by situation" centerLabel="SKUs" slices={bySituation} /></div>),
        summary: [{ metric: 'SKUs out of stock', value: rows.length }, { metric: 'Daily demand at risk at cost (EUR)', value: round(rows.reduce((a, r) => a + (r.lost as number), 0)) }],
        note: 'Current position from SmartStock stock. Daily demand at cost is the value of demand that cannot be served each day the item stays out.',
      };
    }
    case 'tx_errors':
    default: {
      const log = await fetchAllRows<{ module_key: string; outcome: string }>((from, to) =>
        supabase.from('transaction_log').select('module_key, outcome').gte('occurred_at', sinceIso(30)).range(from, to) as any);
      const mods = Array.from(new Set(log.map((e) => e.module_key))).sort();
      const rows = mods.map((m) => {
        const es = log.filter((e) => e.module_key === m);
        const s = es.filter((e) => e.outcome === 'success').length;
        const er = es.filter((e) => e.outcome === 'error').length;
        const w = es.filter((e) => e.outcome === 'warning').length;
        return { module: m.replace(/_/g, ' '), success: s, error: er, warning: w, total: es.length, rate: es.length ? Math.round((s / es.length) * 100) : 0 } as Row;
      });
      return {
        rows,
        columns: cols([['module', 'Module'], ['success', 'Success'], ['error', 'Error'], ['warning', 'Warning'], ['total', 'Total'], ['rate', 'Success rate %']]),
        chart: rows.length === 0 ? null : (<div><h4 className="text-[11px] font-semibold text-[#475467] mb-1">Outcomes by module</h4><BarChart ariaLabel="Transaction outcomes by module" labels={rows.map((r) => String(r.module))} series={[{ name: 'Success', color: STATUS_COLORS.success, values: rows.map((r) => r.success as number) }, { name: 'Error', color: STATUS_COLORS.error, values: rows.map((r) => r.error as number) }, { name: 'Warning', color: STATUS_COLORS.warning, values: rows.map((r) => r.warning as number) }]} /></div>),
        summary: [{ metric: 'Transactions', value: log.length }, { metric: 'Errors', value: log.filter((e) => e.outcome === 'error').length }],
      };
    }
  }
}

export default function ReportsPage() {
  return (
    <RoleGuard module="reports">
      <ReportsInner />
    </RoleGuard>
  );
}

const EMPTY: Report = { columns: [], rows: [], chart: null, summary: [] };

function ReportsInner() {
  const { t } = useI18n();
  const { tenantId, availableStores, activeStoreId } = useStoreContext();
  const [active, setActive] = useState('sales_trend');
  const [store, setStore] = useState<string>('all');
  const chartRef = useRef<HTMLDivElement>(null);

  const storesQ = useLive(async () => {
    const ids = availableStores.map((s) => s.store_id);
    let q = supabase.from('stores').select('id, name, sap_plant_code').order('name');
    if (ids.length) q = q.in('id', ids);
    const rows = must(await q) as { id: string; name: string; sap_plant_code: string | null }[];
    return rows.map((s) => ({ id: s.id, name: s.name, plant: s.sap_plant_code }));
  }, [availableStores.map((s) => s.store_id).join(',')], [] as StoreRef[], Boolean(tenantId));

  const def = REPORTS.find((r) => r.key === active)!;
  const stores = storesQ.data;
  const storeIds = useMemo(() => (store === 'all' ? stores.map((s) => s.id) : [store]), [store, stores]);

  const reportQ = useLive(() => buildReport(active, stores, storeIds), [active, storeIds.join(',')], EMPTY, Boolean(tenantId) && stores.length > 0);
  const report = reportQ.data;

  const summarySheet: ExportSheet<Row> = { name: 'Summary', rows: report.summary, columns: [{ header: 'Metric', value: (r) => r.metric }, { header: 'Value', value: (r) => r.value }] };
  const storeLabel = store === 'all' ? 'All stores' : stores.find((s) => s.id === store)?.name ?? '';

  return (
    <div className="space-y-5">
      <PageHeader
        title={t('Reports')}
        subtitle="Operational reports computed from live SmartStock data. Export any report to Excel (with a summary sheet), CSV, or PDF (with charts)."
        badge={<Badge status="healthy" size="sm">{REPORTS.length} reports</Badge>}
      />
      {storesQ.error && <ErrorBanner error={storesQ.error} onRetry={storesQ.refresh} />}

      <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
        <nav className="op-card bg-white p-2 h-fit space-y-0.5" aria-label="Report catalog">
          {REPORTS.map((r) => {
            const Icon = r.icon;
            return (
              <button key={r.key} onClick={() => setActive(r.key)} className={`w-full text-start p-2.5 rounded-lg flex gap-2.5 ${active === r.key ? 'bg-[#E8F4F3]' : 'hover:bg-[#F9FAFB]'}`}>
                <Icon className={`w-4 h-4 mt-0.5 shrink-0 ${active === r.key ? 'text-[#14706B]' : 'text-[#667085]'}`} />
                <span>
                  <span className={`block text-xs font-semibold ${active === r.key ? 'text-[#14706B]' : 'text-[#101828]'}`}>{r.title}</span>
                  <span className="block text-[11px] text-[#667085] leading-snug">{r.description}</span>
                </span>
              </button>
            );
          })}
        </nav>

        <div className="lg:col-span-3 space-y-4">
          <div className="op-card bg-white p-4 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold text-[#101828] flex items-center gap-2"><FileBarChart className="w-4 h-4 text-[#14706B]" /> {def.title}</h2>
                <p className="text-[11px] text-[#667085]">{def.description}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {def.storeFilter && (
                  <select value={store} onChange={(e) => setStore(e.target.value)} className="border border-[#D0D5DD] rounded-lg text-xs px-2 h-8 bg-white" aria-label={t('Store')}>
                    <option value="all">All stores</option>
                    {stores.map((s) => <option key={s.id} value={s.id}>{s.plant ? `${s.plant} · ` : ''}{s.name}{s.id === activeStoreId ? ' (current)' : ''}</option>)}
                  </select>
                )}
                <button onClick={reportQ.refresh} className="inline-flex items-center gap-1 px-2.5 h-8 rounded-[6px] border border-[#D0D5DD] bg-white text-xs font-semibold text-[#344054]" aria-label="Refresh">
                  <RefreshCw className={`w-3.5 h-3.5 ${reportQ.loading ? 'animate-spin' : ''}`} />
                </button>
                <ExportMenu
                  title={def.title}
                  subtitle={`${def.storeFilter ? storeLabel + ' · ' : ''}${report.rows.length} rows · ${new Date().toLocaleString()}`}
                  module="reports"
                  landscape
                  rows={report.rows}
                  columns={report.columns}
                  extraSheets={[summarySheet]}
                  pdfHtmlBefore={() => {
                    const el = chartRef.current;
                    if (!el) return undefined;
                    const clone = el.cloneNode(true) as HTMLElement;
                    clone.querySelectorAll('[tabindex]').forEach((n) => n.removeAttribute('tabindex'));
                    return `<div style="display:flex;flex-wrap:wrap;gap:16px">${Array.from(clone.querySelectorAll('svg[role="img"]')).map((s) => `<div style="flex:1;min-width:260px">${(s as SVGElement).outerHTML}</div>`).join('')}</div>`;
                  }}
                />
              </div>
            </div>
            {reportQ.error ? <ErrorBanner error={reportQ.error} onRetry={reportQ.refresh} /> : reportQ.loading ? <Loading /> : (
              <>
                {report.note && <p className="text-[11px] text-[#667085]">{report.note}</p>}
                <div ref={chartRef}>{report.chart}</div>
              </>
            )}
          </div>

          {!reportQ.loading && !reportQ.error && report.columns.length > 0 && (
            <div className="op-card bg-white overflow-hidden">
              <div className="p-3 border-b border-[#EAECF0] flex flex-wrap gap-3 text-xs">
                {report.summary.map((s) => (
                  <span key={String(s.metric)} className="px-2 py-1 rounded bg-[#F9FAFB] border border-[#EAECF0]"><span className="text-[#667085]">{s.metric}:</span> <b className="font-mono text-[#101828]">{typeof s.value === 'number' ? s.value.toLocaleString() : s.value}</b></span>
                ))}
              </div>
              <div className="overflow-x-auto max-h-[480px]">
                <table className="w-full text-xs border-collapse min-w-[640px]">
                  <thead className="sticky top-0">
                    <tr className="border-b border-[#EAECF0] bg-[#F9FAFB] text-[#667085]">
                      {report.columns.map((c) => <th key={c.header} className="py-2.5 px-3 font-semibold text-start whitespace-nowrap">{c.header}</th>)}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EAECF0]">
                    {report.rows.slice(0, 1000).map((r, i) => (
                      <tr key={i} className="hover:bg-[#F9FAFB]">
                        {report.columns.map((c) => {
                          const v = c.value(r);
                          return <td key={c.header} className={`py-2 px-3 ${typeof v === 'number' ? 'text-end font-mono' : 'text-[#344054]'}`}>{typeof v === 'number' ? v.toLocaleString() : v}</td>;
                        })}
                      </tr>
                    ))}
                    {report.rows.length === 0 && <tr><td colSpan={report.columns.length} className="py-8 text-center text-[#667085]">No data for this selection.</td></tr>}
                  </tbody>
                </table>
              </div>
              {report.rows.length > 1000 && <p className="p-2 text-[11px] text-[#667085]">Showing 1,000 of {report.rows.length.toLocaleString()} rows; the export has all of them.</p>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
