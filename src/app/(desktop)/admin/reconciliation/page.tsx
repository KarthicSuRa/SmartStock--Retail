'use client';

// /src/app/(desktop)/admin/reconciliation/page.tsx
// SmartStock — Reconciliation console.
//
// Shows the latest SAP-vs-SmartStock comparison per store and material from
// inventory_reconciliations (written by erp-reconciliation and
// reconciliation-engine). "Run SAP comparison" calls erp-reconciliation for
// the selected store. Reads and writes run as the signed-in user (RLS).

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useToast } from '@/hooks/useToast';
import { DataTable, Column } from '@/components/ui/DataTable';
import { Badge } from '@/components/ui/Badge';
import { Drawer } from '@/components/ui/Drawer';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { InventoryConfidenceBar } from '@/components/domain/InventoryConfidenceBar';
import { MANAGER_ROLES, invokeFunction, createCountTask, formatAgo } from '@/lib/operations';
import { ClipboardList, RefreshCw, Play, ArrowRight } from 'lucide-react';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECENT_LIMIT = 5000;

interface ReconRecord {
  id: string;
  location_id: string;
  material_id: string;
  sku: string | null;
  expected_qty: number;
  sap_qty: number;
  total_variance: number;
  explained_variance: number;
  unexplained_variance: number;
  status: string;
  explanation: Record<string, any> | null;
  operational_case_id: string | null;
  created_at: string;
}

interface ReconRow {
  key: string;
  recordId: string;
  storeId: string;
  storeName: string;
  plantCode: string | null;
  materialId: string;
  sku: string;
  productName: string;
  smartStockQty: number;
  sapQty: number;
  difference: number;
  explained: number;
  unexplained: number;
  pendingScrap: number;
  posSales: number;
  posReturns: number;
  inTransit: number;
  posCutoff: string | null;
  posCutoffSource: string | null;
  posCutoffStale: boolean;
  posCutoffNote: string | null;
  /** Signed parts of `explained`; null for records written before the parts were stored. */
  explainedBy: { scrap: number; pos_net: number } | null;
  exposure: number | null;
  confidence: number | null;
  status: string;
  caseId: string | null;
  reconciledAt: string;
}

interface StoreRow {
  id: string;
  name: string;
  sap_plant_code: string | null;
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));
const signed = (n: number) => (n > 0 ? `+${fmt(n)}` : fmt(n));

export default function ReconciliationConsolePage() {
  const { density, tenantId, role, activeStoreId } = useStoreContext();
  const { toast } = useToast();
  const [stores, setStores] = useState<StoreRow[]>([]);
  const [storeFilter, setStoreFilter] = useState<string>('ALL');
  const [records, setRecords] = useState<ReconRecord[]>([]);
  const [confidence, setConfidence] = useState<Map<string, number>>(new Map());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [running, setRunning] = useState(false);
  const [lastRun, setLastRun] = useState<Record<string, any> | null>(null);
  const [selectedRow, setSelectedRow] = useState<ReconRow | null>(null);
  const [creatingTask, setCreatingTask] = useState(false);

  const canRun = MANAGER_ROLES.has(role);

  useEffect(() => {
    if (activeStoreId && UUID_RE.test(activeStoreId)) setStoreFilter(activeStoreId);
  }, [activeStoreId]);

  const load = useCallback(async () => {
    if (!tenantId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const { data: storeRows, error: storeErr } = await supabase
        .from('stores')
        .select('id, name, sap_plant_code')
        .order('name');
      if (storeErr) throw storeErr;
      setStores((storeRows ?? []) as StoreRow[]);

      let q = supabase
        .from('inventory_reconciliations')
        .select('id, location_id, material_id, sku, expected_qty, sap_qty, total_variance, explained_variance, unexplained_variance, status, explanation, operational_case_id, created_at')
        .order('created_at', { ascending: false })
        .limit(RECENT_LIMIT);
      if (storeFilter !== 'ALL') q = q.eq('location_id', storeFilter);
      const { data, error } = await q;
      if (error) throw error;

      // Latest record per store + material.
      const seen = new Set<string>();
      const latest: ReconRecord[] = [];
      for (const r of (data ?? []) as ReconRecord[]) {
        const k = `${r.location_id}:${r.material_id}`;
        if (seen.has(k)) continue;
        seen.add(k);
        latest.push(r);
      }
      setRecords(latest);

      // Current confidence for the items that differ.
      const differing = latest.filter((r) => r.status !== 'MATCHED');
      const conf = new Map<string, number>();
      const materialIds = Array.from(new Set(differing.map((r) => r.material_id)));
      for (let i = 0; i < materialIds.length; i += 200) {
        const { data: pos } = await supabase
          .from('inventory_position')
          .select('location_id, material_id, confidence_score')
          .in('material_id', materialIds.slice(i, i + 200));
        for (const p of pos ?? []) conf.set(`${p.location_id}:${p.material_id}`, Number(p.confidence_score));
      }
      setConfidence(conf);
    } catch (err) {
      setLoadError((err as Error).message);
      setRecords([]);
    } finally {
      setLoading(false);
    }
  }, [tenantId, storeFilter]);

  useEffect(() => {
    load();
  }, [load]);

  const storeById = useMemo(() => new Map(stores.map((s) => [s.id, s])), [stores]);

  const rows: ReconRow[] = useMemo(() => records.map((r) => {
    const store = storeById.get(r.location_id);
    const ex = r.explanation ?? {};
    return {
      key: `${r.location_id}:${r.material_id}`,
      recordId: r.id,
      storeId: r.location_id,
      storeName: store?.name ?? 'Unknown store',
      plantCode: store?.sap_plant_code ?? ex.sap_plant ?? null,
      materialId: r.material_id,
      sku: r.sku ?? '—',
      productName: ex.product_name ?? r.sku ?? 'Unknown item',
      smartStockQty: Number(r.expected_qty),
      sapQty: Number(r.sap_qty),
      difference: Number(r.total_variance),
      explained: Number(r.explained_variance),
      unexplained: Number(r.unexplained_variance),
      pendingScrap: Number(ex.pending_scrap_qty ?? 0),
      posSales: Number(ex.pos_unposted_sales_qty ?? 0),
      posReturns: Number(ex.pending_return_qty ?? 0),
      inTransit: Number(ex.in_transit_qty ?? 0),
      posCutoff: ex.pos_cutoff ?? null,
      posCutoffSource: ex.pos_cutoff_source ?? null,
      posCutoffStale: Boolean(ex.pos_cutoff_stale),
      posCutoffNote: ex.pos_cutoff_note ?? null,
      explainedBy: ex.explained_by
        ? {
            scrap: Number(ex.explained_by.scrap ?? 0),
            // Records from before 0890 stored returns separately; they were POS timing too.
            pos_net: Number(ex.explained_by.pos_net ?? ex.explained_by.returns ?? 0),
          }
        : null,
      exposure: ex.financial_exposure != null ? Number(ex.financial_exposure) : null,
      confidence: confidence.get(`${r.location_id}:${r.material_id}`) ?? null,
      status: r.status,
      caseId: r.operational_case_id,
      reconciledAt: r.created_at,
    };
  }), [records, storeById, confidence]);

  const totals = useMemo(() => {
    const matched = rows.filter((r) => r.status === 'MATCHED').length;
    const explained = rows.filter((r) => r.status === 'EXPLAINED_VARIANCE').length;
    const unexplained = rows.length - matched - explained;
    const lastAt = rows.reduce<string | null>((m, r) => (!m || r.reconciledAt > m ? r.reconciledAt : m), null);
    return {
      matched,
      explained,
      unexplained,
      rate: rows.length ? ((matched + explained) / rows.length) * 100 : null,
      lastAt,
    };
  }, [rows]);

  const tableRows = useMemo(
    () => rows
      .filter((r) => (showAll ? r.status !== 'MATCHED' : r.status !== 'MATCHED' && r.status !== 'EXPLAINED_VARIANCE'))
      .sort((a, b) => (b.exposure ?? 0) - (a.exposure ?? 0) || Math.abs(b.unexplained) - Math.abs(a.unexplained)),
    [rows, showAll],
  );

  const runComparison = async () => {
    if (storeFilter === 'ALL') return;
    setRunning(true);
    const { data, error } = await invokeFunction('erp-reconciliation', { store_id: storeFilter });
    setRunning(false);
    if (error) {
      toast({ type: 'error', title: 'SAP comparison failed', description: error });
      return;
    }
    setLastRun(data);
    toast({
      type: 'success',
      title: `Compared ${data?.reconciled ?? 0} materials with SAP`,
      description: `${data?.matched ?? 0} matched, ${data?.explained ?? 0} explained, ${data?.unexplained ?? 0} need investigation` +
        (data?.cases_opened ? ` (${data.cases_opened} new case${data.cases_opened === 1 ? '' : 's'})` : '') + '.',
    });
    await load();
  };

  const handleCreateTask = async (row: ReconRow) => {
    if (!tenantId) return;
    setCreatingTask(true);
    const { error, existing } = await createCountTask({
      tenantId,
      caseId: row.caseId,
      locationId: row.storeId,
      materialId: row.materialId,
      sku: row.sku,
      productName: row.productName,
      reason: 'Confirm the shelf quantity (Difference with SAP)',
      expectedQty: row.smartStockQty,
      sapQty: row.sapQty,
      dueInHours: 24,
    });
    setCreatingTask(false);
    if (error) {
      toast({ type: 'error', title: 'Count task not created', description: error });
      return;
    }
    toast({
      type: 'success',
      title: existing ? 'A count task is already open' : 'Count task created',
      description: 'Floor staff will see it in their task list.',
    });
    setSelectedRow(null);
  };

  const columns: Column<ReconRow>[] = [
    {
      key: 'storeName',
      header: 'Store',
      render: (r) => (
        <span className="font-medium text-xs text-[#101828]">
          {r.storeName} {r.plantCode && <span className="text-[10px] font-mono text-[#667085]">({r.plantCode})</span>}
        </span>
      ),
    },
    {
      key: 'productName',
      header: 'Product',
      render: (r) => (
        <div>
          <p className="font-semibold text-xs text-[#101828]">{r.productName}</p>
          <p className="text-[11px] font-mono text-[#667085]">{r.sku}</p>
        </div>
      ),
    },
    { key: 'smartStockQty', header: 'SmartStock', align: 'right', render: (r) => <span className="font-mono text-xs font-semibold text-[#101828]">{fmt(r.smartStockQty)}</span> },
    { key: 'sapQty', header: 'SAP', align: 'right', render: (r) => <span className="font-mono text-xs text-[#475467]">{fmt(r.sapQty)}</span> },
    {
      key: 'unexplained',
      header: 'Unexplained',
      align: 'right',
      render: (r) => (
        <span className={`font-mono text-xs font-bold ${r.unexplained === 0 ? 'text-[#1570EF]' : r.unexplained < 0 ? 'text-[#D92D20]' : 'text-[#DC6803]'}`}>
          {r.unexplained === 0 ? 'explained' : signed(r.unexplained)}
        </span>
      ),
    },
    {
      key: 'exposure',
      header: 'Value',
      align: 'right',
      render: (r) => <span className="font-mono text-xs text-[#475467]">{r.exposure != null && r.exposure > 0 ? `€${r.exposure.toLocaleString()}` : '—'}</span>,
    },
    {
      key: 'confidence',
      header: 'Confidence',
      render: (r) => (r.confidence != null ? <div className="w-28"><InventoryConfidenceBar score={Math.round(r.confidence)} /></div> : <span className="text-xs text-[#98A2B3]">—</span>),
    },
  ];

  const selectedStore = storeFilter !== 'ALL' ? storeById.get(storeFilter) : undefined;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="op-card p-6 bg-white flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Badge status={totals.lastAt ? 'healthy' : 'pending'} size="sm">
              {totals.lastAt ? `Last comparison ${formatAgo(totals.lastAt)}` : 'No comparison yet'}
            </Badge>
          </div>
          <h1 className="text-xl font-semibold text-[#101828] tracking-tight">Inventory Reconciliation Console</h1>
          <p className="text-xs text-[#475467]">
            SmartStock&apos;s stock compared with SAP unrestricted-use stock, per store and material.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center gap-3">
          <select
            value={storeFilter}
            onChange={(e) => setStoreFilter(e.target.value)}
            className="text-xs border border-[#D0D5DD] rounded-[6px] px-2 py-1.5 bg-white"
            aria-label="Store"
          >
            <option value="ALL">All stores</option>
            {stores.map((s) => (
              <option key={s.id} value={s.id}>{s.name}{s.sap_plant_code ? ` (${s.sap_plant_code})` : ''}</option>
            ))}
          </select>
          {canRun && (
            <Button
              variant="primary"
              size="sm"
              isLoading={running}
              disabled={storeFilter === 'ALL'}
              title={storeFilter === 'ALL' ? 'Choose a store first' : undefined}
              onClick={runComparison}
              className="whitespace-nowrap"
              leftIcon={<Play className="w-3.5 h-3.5" />}
            >
              Run SAP comparison
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={load} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>
            Refresh
          </Button>
          <div className="text-right bg-[#F9FAFB] p-3 rounded-[6px] border border-[#EAECF0]">
            <span className="text-[10px] uppercase font-semibold text-[#667085] block">Reconciled</span>
            <span className="text-2xl font-bold font-mono text-[#039855]">
              {totals.rate == null ? '—' : `${totals.rate.toFixed(totals.rate === 100 ? 0 : 1)}%`}
            </span>
          </div>
        </div>
      </div>

      {lastRun?.unmapped_sap_materials?.count > 0 && (
        <div className="p-3 rounded-[6px] bg-[#FEF6EE] border border-[#FEDF89] text-xs text-[#B54708]">
          {lastRun.unmapped_sap_materials.count} SAP material{lastRun.unmapped_sap_materials.count === 1 ? ' is' : 's are'} not in SmartStock&apos;s
          material master and were not compared (for example {lastRun.unmapped_sap_materials.sample.slice(0, 3).map((m: any) => m.sap_material).join(', ')}).
          Run the SAP master data sync to include them.
        </div>
      )}

      {/* Breakdown */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 font-mono text-center">
        <div className="op-card p-4 bg-white">
          <span className="text-[11px] font-sans text-[#667085] block">Matched</span>
          <span className="text-lg font-bold text-[#039855]">{totals.matched.toLocaleString()}</span>
        </div>
        <div className="op-card p-4 bg-white">
          <span className="text-[11px] font-sans text-[#667085] block">Explained (scrap and POS sales not yet in SAP)</span>
          <span className="text-lg font-bold text-[#1570EF]">{totals.explained.toLocaleString()}</span>
        </div>
        <div className="op-card p-4 bg-white border-[#FECDCA] bg-[#FEF3F2]/30">
          <span className="text-[11px] font-sans text-[#D92D20] font-semibold block">Needs investigation</span>
          <span className="text-lg font-bold text-[#D92D20]">{totals.unexplained.toLocaleString()}</span>
        </div>
      </div>

      {/* Table */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-[#101828]">
            {showAll ? 'All differences' : 'Unexplained differences'} ({tableRows.length})
          </h2>
          <label className="text-xs text-[#475467] flex items-center gap-1.5">
            <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
            Include explained differences
          </label>
        </div>
        {!tenantId ? (
          <EmptyState title="Your account is not assigned to a tenant" description="Ask an administrator to assign your tenant and role, then sign out and back in." />
        ) : loadError ? (
          <EmptyState title="Could not load reconciliation results" description={loadError} actionLabel="Try again" onAction={load} />
        ) : !loading && rows.length === 0 ? (
          <EmptyState
            title="No SAP comparison has run yet"
            description={canRun
              ? `Choose a store and select "Run SAP comparison". It reads SAP stock for the store's plant and compares it with SmartStock.`
              : 'A store manager or administrator can run the SAP comparison.'}
          />
        ) : (
          <DataTable
            columns={columns}
            data={tableRows}
            keyExtractor={(r) => r.key}
            density={density}
            isLoading={loading}
            emptyMessage="No differences to investigate."
            onRowClick={(r) => setSelectedRow(r)}
          />
        )}
        {records.length >= RECENT_LIMIT && (
          <p className="text-[11px] text-[#667085]">Showing the latest {RECENT_LIMIT.toLocaleString()} comparison records. Choose a store to narrow the view.</p>
        )}
      </div>

      {/* Drawer */}
      {selectedRow && (
        <Drawer
          isOpen={Boolean(selectedRow)}
          onClose={() => setSelectedRow(null)}
          title={selectedRow.productName}
          subtitle={`SKU: ${selectedRow.sku} · ${selectedRow.storeName}`}
          badge={<Badge status={selectedRow.unexplained === 0 ? 'info' : 'warning'} size="sm">{selectedRow.status.replace(/_/g, ' ').toLowerCase()}</Badge>}
          footer={
            <div className="flex gap-2 justify-end w-full">
              {selectedRow.caseId && (
                <Link href="/actions">
                  <Button variant="secondary" size="sm" rightIcon={<ArrowRight className="w-4 h-4" />}>Open in Actions</Button>
                </Link>
              )}
              {selectedRow.caseId && (
                <Button variant="primary" size="sm" isLoading={creatingTask} onClick={() => handleCreateTask(selectedRow)} leftIcon={<ClipboardList className="w-4 h-4" />}>
                  Create count task
                </Button>
              )}
            </div>
          }
        >
          <div className="space-y-6">
            <div className="space-y-3 p-4 bg-[#F9FAFB] rounded-[6px] border border-[#EAECF0]">
              <h4 className="text-xs font-semibold text-[#101828]">Comparison</h4>
              <div className="space-y-2 text-xs font-mono">
                <div className="flex justify-between text-[#101828]"><span>SmartStock estimate:</span><strong>{fmt(selectedRow.smartStockQty)}</strong></div>
                <div className="flex justify-between text-[#667085]"><span>SAP unrestricted stock{selectedRow.plantCode ? ` (plant ${selectedRow.plantCode})` : ''}:</span><span>{fmt(selectedRow.sapQty)}</span></div>
                <div className="flex justify-between text-[#D92D20] pt-1 border-t border-[#EAECF0]"><span>Difference (SAP − SmartStock):</span><strong>{signed(selectedRow.difference)}</strong></div>
              </div>
            </div>

            <div className="space-y-2 text-xs">
              <h4 className="font-semibold text-[#101828]">Explained by</h4>
              <div className="p-3 bg-white rounded-[6px] border border-[#EAECF0] space-y-1.5 font-mono">
                <div className="flex justify-between text-[#475467]">
                  <span>Scrap recorded, not yet posted to SAP ({fmt(selectedRow.pendingScrap)} pending):</span>
                  <span>{signed(selectedRow.explainedBy ? selectedRow.explainedBy.scrap : selectedRow.explained)}</span>
                </div>
                <div className="flex justify-between text-[#475467]">
                  <span>POS sales and returns not yet in SAP ({fmt(selectedRow.posSales)} sold, {fmt(selectedRow.posReturns)} returned {selectedRow.posCutoffSource === 'SAP' && selectedRow.posCutoff ? `since SAP's last POS posting, ${new Date(selectedRow.posCutoff).toLocaleString()}` : 'since the last SAP stock snapshot (SAP has no POS postings for this store)'}):</span>
                  <span>{signed(selectedRow.explainedBy?.pos_net ?? 0)}</span>
                </div>
                {selectedRow.posCutoffStale && <p className="text-[11px] font-sans text-[#B54708]">SAP could not be asked for its last POS posting on this run; an earlier value was used.{selectedRow.posCutoffNote ? ` ${selectedRow.posCutoffNote}` : ''}</p>}
                {selectedRow.inTransit > 0 && <p className="text-[11px] font-sans text-[#667085]">{fmt(selectedRow.inTransit)} units are in transit to the store. They are in neither SAP's available stock nor SmartStock's, so they explain nothing here.</p>}
                <div className="flex justify-between text-[#D92D20] font-bold pt-1 border-t border-[#F2F4F7]">
                  <span>Unexplained:</span>
                  <span>{signed(selectedRow.unexplained)}</span>
                </div>
                {selectedRow.exposure != null && selectedRow.exposure > 0 && (
                  <div className="flex justify-between text-[#475467]"><span>Value of unexplained units:</span><span>€{selectedRow.exposure.toLocaleString()}</span></div>
                )}
              </div>
            </div>

            <div className="p-4 rounded-[6px] bg-[#E8F4F3] border border-[#14706B]/20 space-y-1">
              <span className="text-[10px] uppercase font-semibold text-[#14706B] tracking-wider block">Next step</span>
              <p className="text-xs font-semibold text-[#101828]">
                {selectedRow.unexplained === 0
                  ? 'No action needed. The difference clears when SAP receives the pending scrap and the store\'s POS sales and returns.'
                  : 'Count the item. A manager then approves the adjustment in Actions, or accepts the SAP quantity there.'}
              </p>
            </div>

            <p className="text-[10px] font-mono text-[#98A2B3]">
              Compared {new Date(selectedRow.reconciledAt).toLocaleString()}{selectedStore ? '' : ` · ${selectedRow.storeName}`}
            </p>
          </div>
        </Drawer>
      )}
    </div>
  );
}
