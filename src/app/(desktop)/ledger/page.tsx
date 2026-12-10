'use client';

// /src/app/(desktop)/ledger/page.tsx
// Stock ledger: every inventory event recorded for the active store (POS
// sales, SAP checkpoints, receipts, transfers, write-offs, counts), newest
// first, with totals per event type for the chosen period. This is the audit
// trail behind every quantity on the Inventory screen.

import React, { useMemo, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { Button } from '@/components/ui/Button';
import { PageHeader, ErrorBanner, Card, NoStore, Loading } from '@/components/ui/Live';
import { useLive, fetchAllRows, must, num, humanize, downloadCsv, EVENT_LABEL } from '@/lib/live';
import { RefreshCw, Download, Search } from 'lucide-react';

interface EventRow {
  id: string;
  material_id: string | null;
  event_type: string;
  quantity_delta: number | null;
  unit_of_measure: string | null;
  source_system: string;
  business_timestamp: string;
  reference_type: string | null;
  reference_id: string | null;
  sequence_status: string;
  quarantined: boolean | null;
}

const PERIODS = { '1': 'Today', '7': '7 days', '30': '30 days' } as const;
type Period = keyof typeof PERIODS;
const ABSOLUTE = new Set(['SAP_CHECKPOINT', 'PHYSICAL_COUNT']);

export default function LedgerPage() {
  const { tenantId, activeStoreId, activeStoreName } = useStoreContext();
  const [period, setPeriod] = useState<Period>('7');
  const [type, setType] = useState('ALL');
  const [term, setTerm] = useState('');
  const [applied, setApplied] = useState('');
  const enabled = Boolean(tenantId && activeStoreId);

  const { data, loading, error, refresh } = useLive(async () => {
    const since = period === '1'
      ? new Date(new Date().setHours(0, 0, 0, 0)).toISOString()
      : new Date(Date.now() - Number(period) * 86400_000).toISOString();

    // An item search narrows the ledger to the matching materials.
    let materialFilter: string[] | null = null;
    if (applied) {
      const like = `%${applied.replace(/[%_,()]/g, ' ')}%`;
      const mats = must(await supabase.from('material_master').select('id').or(`sku.ilike.${like},description.ilike.${like}`).limit(200)) as { id: string }[];
      materialFilter = mats.map((m) => m.id);
      if (!materialFilter.length) return { events: [] as EventRow[], names: new Map<string, { sku: string; description: string | null }>(), capped: false };
    }

    const events = await fetchAllRows<EventRow>((from, to) => {
      let q = supabase.from('inventory_events')
        .select('id, material_id, event_type, quantity_delta, unit_of_measure, source_system, business_timestamp, reference_type, reference_id, sequence_status, quarantined')
        .eq('location_id', activeStoreId!)
        .gte('business_timestamp', since)
        .order('business_timestamp', { ascending: false })
        .range(from, to);
      if (type !== 'ALL') q = q.eq('event_type', type);
      if (materialFilter) q = q.in('material_id', materialFilter);
      return q as any;
    }, 10_000);

    const ids = [...new Set(events.map((e) => e.material_id).filter(Boolean))] as string[];
    const names = new Map<string, { sku: string; description: string | null }>();
    for (let i = 0; i < ids.length; i += 300) {
      const rows = must(await supabase.from('material_master').select('id, sku, description').in('id', ids.slice(i, i + 300))) as { id: string; sku: string; description: string | null }[];
      rows.forEach((r) => names.set(r.id, r));
    }
    return { events, names, capped: events.length >= 10_000 };
  }, [activeStoreId, period, type, applied], { events: [] as EventRow[], names: new Map(), capped: false }, enabled);

  const totals = useMemo(() => {
    const t = new Map<string, { n: number; qty: number }>();
    for (const e of data.events) {
      const r = t.get(e.event_type) ?? { n: 0, qty: 0 };
      r.n++;
      if (!ABSOLUTE.has(e.event_type)) r.qty += num(e.quantity_delta) ?? 0;
      t.set(e.event_type, r);
    }
    return [...t.entries()].sort((a, b) => b[1].n - a[1].n);
  }, [data.events]);

  if (!tenantId) return <NoStore />;

  const name = (id: string | null) => (id ? data.names.get(id) : undefined);
  const shown = data.events.slice(0, 500);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Stock ledger"
        subtitle={`${activeStoreName ?? ''} · every stock event behind the live quantities`}
        actions={
          <>
            <Button variant="ghost" size="sm" onClick={refresh} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>Refresh</Button>
            <Button variant="secondary" size="sm" disabled={!data.events.length} leftIcon={<Download className="w-3.5 h-3.5" />}
              onClick={() => downloadCsv(`ledger-${activeStoreName ?? 'store'}.csv`, data.events.map((e) => ({
                time: e.business_timestamp, event: e.event_type, sku: name(e.material_id)?.sku, description: name(e.material_id)?.description,
                quantity: e.quantity_delta, uom: e.unit_of_measure, source: e.source_system, reference: e.reference_id, sequence: e.sequence_status,
              })))}>
              Export
            </Button>
          </>
        }
      />
      <ErrorBanner error={error} onRetry={refresh} />

      <div className="flex flex-col md:flex-row gap-2 md:items-center">
        <form className="relative max-w-sm flex-1" onSubmit={(e) => { e.preventDefault(); setApplied(term.trim()); }}>
          <Search className="w-3.5 h-3.5 text-[#98A2B3] absolute left-2.5 top-2.5" />
          <input value={term} onChange={(e) => setTerm(e.target.value)} placeholder="SKU or name, then Enter"
            className="w-full pl-8 pr-3 py-2 text-xs border border-[#D0D5DD] rounded-[6px] focus:outline-none focus:border-[#14706B]" />
        </form>
        <select value={type} onChange={(e) => setType(e.target.value)} className="text-xs border border-[#D0D5DD] rounded-[6px] px-2 py-2" aria-label="Event type">
          <option value="ALL">All event types</option>
          {Object.entries(EVENT_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        <div className="flex gap-1">
          {(Object.keys(PERIODS) as Period[]).map((p) => (
            <button key={p} onClick={() => setPeriod(p)}
              className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border ${period === p ? 'bg-[#14706B] text-white border-[#14706B]' : 'bg-white text-[#475467] border-[#D0D5DD]'}`}>
              {PERIODS[p]}
            </button>
          ))}
        </div>
      </div>

      {totals.length > 0 && (
        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-2">
          {totals.map(([t, r]) => (
            <div key={t} className="op-card p-3 bg-white border border-[#E4E7EC] rounded-[8px]">
              <p className="text-[11px] text-[#667085]">{EVENT_LABEL[t] ?? humanize(t)}</p>
              <p className="text-sm font-mono font-semibold">{r.n}</p>
              {!ABSOLUTE.has(t) && <p className="text-[11px] font-mono text-[#475467]">{r.qty > 0 ? '+' : ''}{Math.round(r.qty * 1000) / 1000} units</p>}
            </div>
          ))}
        </div>
      )}

      <Card title={`Events (${data.events.length}${data.capped ? '+' : ''})`}>
        {loading && !data.events.length ? <Loading /> : data.events.length === 0 ? (
          <p className="text-xs text-[#667085] py-4 text-center">No stock events in this period.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[11px] uppercase text-[#667085] border-b border-[#EAECF0]">
                  <th className="py-2 pr-3">When</th>
                  <th className="py-2 pr-3">Event</th>
                  <th className="py-2 pr-3">Item</th>
                  <th className="py-2 pr-3 text-right">Quantity</th>
                  <th className="py-2 pr-3">Source</th>
                  <th className="py-2">Reference</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F2F4F7]">
                {shown.map((e) => {
                  const d = num(e.quantity_delta);
                  const m = name(e.material_id);
                  return (
                    <tr key={e.id} className={e.quarantined ? 'bg-[#FFFAEB]' : ''}>
                      <td className="py-1.5 pr-3 font-mono text-[11px] whitespace-nowrap">{new Date(e.business_timestamp).toLocaleString()}</td>
                      <td className="py-1.5 pr-3">
                        {EVENT_LABEL[e.event_type] ?? humanize(e.event_type)}
                        {e.sequence_status !== 'IN_ORDER' && <span className="text-[#B54708]"> · {humanize(e.sequence_status)}</span>}
                        {e.quarantined && <span className="text-[#B54708]"> · quarantined</span>}
                      </td>
                      <td className="py-1.5 pr-3">{m ? <>{m.description ?? m.sku} <span className="font-mono text-[#98A2B3]">{m.sku}</span></> : <span className="text-[#98A2B3]">—</span>}</td>
                      <td className="py-1.5 pr-3 text-right font-mono">
                        {d == null ? '—' : ABSOLUTE.has(e.event_type) ? `= ${d}` : d > 0 ? `+${d}` : d} {e.unit_of_measure ?? ''}
                      </td>
                      <td className="py-1.5 pr-3">{e.source_system}</td>
                      <td className="py-1.5 font-mono text-[11px] text-[#667085]">{e.reference_id ? `${e.reference_type ? `${humanize(e.reference_type)} ` : ''}${e.reference_id}` : '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {data.events.length > shown.length && (
              <p className="text-[11px] text-[#667085] pt-2">Showing the newest {shown.length}. Export includes all {data.events.length}{data.capped ? ' (capped at 10,000; narrow the period)' : ''}.</p>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}
