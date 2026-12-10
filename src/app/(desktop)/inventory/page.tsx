'use client';

// /src/app/(desktop)/inventory/page.tsx
// Live inventory for the active store: every tracked item from
// v_inventory_planning, searchable and filterable, with a detail drawer.

import React, { useMemo, useState } from 'react';
import { useStoreContext } from '@/hooks/useStoreContext';
import { DataTable, Column } from '@/components/ui/DataTable';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { InventoryConfidenceBar } from '@/components/domain/InventoryConfidenceBar';
import { ProductDrawer } from '@/components/domain/ProductDrawer';
import { PageHeader, ErrorBanner, Stat, NoStore } from '@/components/ui/Live';
import {
  useLive, fetchPlanning, PlanningRow, qty, eur, downloadCsv, STOCK_STATUS_BADGE, STOCK_STATUS_LABEL,
} from '@/lib/live';
import { formatAgo } from '@/lib/operations';
import { Search, Download, RefreshCw } from 'lucide-react';

type Filter = 'ALL' | 'EXCEPTIONS' | 'CRITICAL_RISK' | 'STOCKOUT_IMMINENT' | 'REPLENISHMENT_NEEDED' | 'LOW_CONFIDENCE' | 'SAP_DIFFERENCE';

export default function InventoryPage() {
  const { tenantId, activeStoreId, activeStoreName, density } = useStoreContext();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('ALL');
  const [selected, setSelected] = useState<PlanningRow | null>(null);

  const { data: rows, loading, error, refresh } = useLive(() => fetchPlanning(activeStoreId), [activeStoreId], [] as PlanningRow[], Boolean(tenantId && activeStoreId));

  const visible = useMemo(() => {
    const term = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (term && !`${r.sku} ${r.description ?? ''} ${r.material_group ?? ''}`.toLowerCase().includes(term)) return false;
      switch (filter) {
        case 'EXCEPTIONS': return r.stock_status !== 'HEALTHY' || (r.confidence_score != null && r.confidence_score < 70) || r.reconciliation_status === 'UNEXPLAINED_VARIANCE';
        case 'LOW_CONFIDENCE': return r.confidence_score != null && r.confidence_score < 70;
        case 'SAP_DIFFERENCE': return r.reconciliation_status === 'UNEXPLAINED_VARIANCE';
        case 'ALL': return true;
        default: return r.stock_status === filter;
      }
    });
  }, [rows, search, filter]);

  if (!tenantId) return <NoStore />;

  const count = (f: (r: PlanningRow) => boolean) => rows.filter(f).length;
  const stockValue = rows.reduce((s, r) => s + (r.unit_cost != null && r.on_hand_qty != null ? r.unit_cost * Math.max(0, r.on_hand_qty) : 0), 0);
  const unpriced = count((r) => r.unit_cost == null);

  const columns: Column<PlanningRow>[] = [
    {
      key: 'sku', header: 'Item', sortable: true,
      render: (r) => (
        <div>
          <p className="text-xs font-semibold text-[#101828]">{r.description ?? r.sku}</p>
          <p className="text-[11px] font-mono text-[#667085]">{r.sku}{r.material_group ? ` · ${r.material_group}` : ''}</p>
        </div>
      ),
    },
    { key: 'available_qty', header: 'Sellable', sortable: true, align: 'right', render: (r) => <span className="font-mono text-xs">{qty(r.available_qty, r.uom)}</span> },
    { key: 'on_hand_qty', header: 'On hand', sortable: true, align: 'right', render: (r) => <span className="font-mono text-xs">{qty(r.on_hand_qty)}</span> },
    {
      key: 'sap_baseline_qty', header: 'SAP', sortable: true, align: 'right',
      render: (r) => <span className={`font-mono text-xs ${r.reconciliation_status === 'UNEXPLAINED_VARIANCE' ? 'text-[#B42318] font-semibold' : ''}`}>{qty(r.sap_baseline_qty)}</span>,
    },
    { key: 'runout_days', header: 'Days left', sortable: true, align: 'right', render: (r) => <span className="font-mono text-xs">{r.runout_days != null ? r.runout_days.toFixed(1) : '—'}</span> },
    {
      key: 'confidence_score', header: 'Confidence', sortable: true,
      render: (r) => r.confidence_score != null ? <div className="w-24"><InventoryConfidenceBar score={Math.round(r.confidence_score)} /></div> : <span className="text-xs text-[#98A2B3]">not scored</span>,
    },
    {
      key: 'stock_status', header: 'Status', sortable: true,
      render: (r) => <Badge status={STOCK_STATUS_BADGE[r.stock_status] ?? 'neutral'} size="sm">{STOCK_STATUS_LABEL[r.stock_status] ?? r.stock_status}</Badge>,
    },
    { key: 'last_movement_at', header: 'Last movement', sortable: true, render: (r) => <span className="text-[11px] text-[#667085]">{r.last_movement_at ? formatAgo(r.last_movement_at) : 'none'}</span> },
  ];

  const FILTERS: { key: Filter; label: string; n: number }[] = [
    { key: 'ALL', label: 'All', n: rows.length },
    { key: 'EXCEPTIONS', label: 'Exceptions', n: count((r) => r.stock_status !== 'HEALTHY' || (r.confidence_score != null && r.confidence_score < 70) || r.reconciliation_status === 'UNEXPLAINED_VARIANCE') },
    { key: 'CRITICAL_RISK', label: 'Critical', n: count((r) => r.stock_status === 'CRITICAL_RISK') },
    { key: 'STOCKOUT_IMMINENT', label: 'Runs out within lead time', n: count((r) => r.stock_status === 'STOCKOUT_IMMINENT') },
    { key: 'REPLENISHMENT_NEEDED', label: 'Below reorder point', n: count((r) => r.stock_status === 'REPLENISHMENT_NEEDED') },
    { key: 'LOW_CONFIDENCE', label: 'Low confidence', n: count((r) => r.confidence_score != null && r.confidence_score < 70) },
    { key: 'SAP_DIFFERENCE', label: 'Unexplained SAP difference', n: count((r) => r.reconciliation_status === 'UNEXPLAINED_VARIANCE') },
  ];

  return (
    <div className="space-y-5">
      <PageHeader
        title="Inventory"
        subtitle={`${activeStoreName ?? ''} · live stock from POS, SAP and floor events`}
        actions={
          <>
            <Button variant="ghost" size="sm" onClick={refresh} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>Refresh</Button>
            <Button
              variant="secondary" size="sm" leftIcon={<Download className="w-3.5 h-3.5" />} disabled={!visible.length}
              onClick={() => downloadCsv(`inventory-${activeStoreName ?? 'store'}.csv`, visible.map((r) => ({
                sku: r.sku, description: r.description, sellable: r.available_qty, on_hand: r.on_hand_qty, reserved: r.reserved_qty,
                in_transit: r.in_transit_qty, sap: r.sap_baseline_qty, sales_per_day: r.forecast_velocity_daily, days_left: r.runout_days,
                safety_stock: r.safety_stock, reorder_point: r.reorder_point, confidence: r.confidence_score, status: r.stock_status,
              })))}
            >
              Export CSV
            </Button>
          </>
        }
      />
      <ErrorBanner error={error} onRetry={refresh} />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Stat label="Items tracked" value={rows.length} />
        <Stat label="Needs attention" value={FILTERS[1].n} tone={FILTERS[1].n ? 'warning' : 'good'} />
        <Stat label="Stock value (on hand)" value={eur(stockValue)} hint={unpriced ? `${unpriced} item${unpriced === 1 ? '' : 's'} without a price` : 'At SAP standard price'} />
        <Stat label="Unexplained SAP differences" value={FILTERS[6].n} tone={FILTERS[6].n ? 'critical' : 'good'} />
      </div>

      <div className="flex flex-col md:flex-row gap-3 md:items-center">
        <div className="relative flex-1 max-w-md">
          <Search className="w-3.5 h-3.5 text-[#98A2B3] absolute left-2.5 top-2.5" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search SKU, name or category"
            className="w-full pl-8 pr-3 py-2 text-xs border border-[#D0D5DD] rounded-[6px] focus:outline-none focus:border-[#14706B]"
          />
        </div>
        <div className="flex flex-wrap gap-1.5">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              onClick={() => setFilter(f.key)}
              className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border ${filter === f.key ? 'bg-[#14706B] text-white border-[#14706B]' : 'bg-white text-[#475467] border-[#D0D5DD]'}`}
            >
              {f.label} ({f.n})
            </button>
          ))}
        </div>
      </div>

      <DataTable
        columns={columns}
        data={visible}
        keyExtractor={(r: PlanningRow) => `${r.store_id}|${r.material_id}`}
        onRowClick={(r: PlanningRow) => setSelected(r)}
        density={density}
        isLoading={loading}
        emptyMessage={rows.length ? 'No items match this filter.' : 'No stock positions yet. They appear after the first SAP stock sync or POS sale.'}
      />

      <ProductDrawer row={selected} onClose={() => setSelected(null)} />
    </div>
  );
}
