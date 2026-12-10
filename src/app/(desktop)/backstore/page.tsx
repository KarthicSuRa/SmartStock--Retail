'use client';

// /src/app/(desktop)/backstore/page.tsx
// Back-store mapping for the active store: where each product sits on the
// sales floor, which back-room bin holds its reserve, and how much is in each.
// Moves are recorded atomically by record_bin_movement (0850): the shelf/bin
// split changes and a bin_movements row is written in one transaction.

import React, { useMemo, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useToast } from '@/hooks/useToast';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { PageHeader, ErrorBanner, Card, NoStore, Loading, Stat } from '@/components/ui/Live';
import { useLive, fetchStorePlant, must, num, downloadCsv, humanize } from '@/lib/live';
import { formatAgo } from '@/lib/operations';
import { RefreshCw, Search, Plus, Download } from 'lucide-react';

interface Mapping { sku: string; shelf_location: string; shelf_capacity: number; min_shelf_qty: number; bin_code: string; shelf_qty: number; backstore_qty: number; uom: string; updated_at: string | null }
interface Bin { bin_code: string; zone: string; storage_location: string | null; capacity_units: number; is_blocked: boolean }
interface Move { id: string; sku: string; movement_type: string; from_location: string | null; to_location: string | null; quantity: number; performed_at: string }
interface Data { plant: string | null; maps: Mapping[]; bins: Bin[]; moves: Move[]; names: Map<string, string> }

const ZONES = ['Ambient Racking', 'Chiller', 'Freezer', 'Secure Cage', 'Receiving Dock', 'Returns / Damaged'];
type Status = 'refill' | 'empty' | 'ok';
const statusOf = (m: Mapping): Status => (m.shelf_qty >= m.min_shelf_qty ? 'ok' : m.backstore_qty > 0 ? 'refill' : 'empty');
const STATUS: Record<Status, { label: string; badge: 'warning' | 'critical' | 'healthy' }> = {
  refill: { label: 'Refill shelf', badge: 'warning' }, empty: { label: 'Shelf low, bin empty', badge: 'critical' }, ok: { label: 'OK', badge: 'healthy' },
};

export default function BackstorePage() {
  const { tenantId, activeStoreId, activeStoreName } = useStoreContext();
  const { toast } = useToast();
  const [tab, setTab] = useState<'products' | 'bins' | 'moves'>('products');
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState<'all' | Status>('all');
  const [move, setMove] = useState<{ m: Mapping; type: 'to_shelf' | 'to_backstore' | 'bin_to_bin'; qty: string; toBin: string } | null>(null);
  const [newMap, setNewMap] = useState<null | { sku: string; shelf_location: string; shelf_capacity: string; min_shelf_qty: string; bin_code: string; shelf_qty: string; backstore_qty: string; uom: string }>(null);
  const [newBin, setNewBin] = useState<null | { bin_code: string; zone: string; capacity_units: string }>(null);
  const [busy, setBusy] = useState(false);
  const enabled = Boolean(tenantId && activeStoreId);

  const { data, loading, error, refresh } = useLive<Data>(async () => {
    const plant = await fetchStorePlant(activeStoreId!);
    if (!plant) return { plant: null, maps: [], bins: [], moves: [], names: new Map() };
    const [maps, bins, moves] = await Promise.all([
      supabase.from('sku_location_map').select('sku, shelf_location, shelf_capacity, min_shelf_qty, bin_code, shelf_qty, backstore_qty, uom, updated_at').eq('plant_code', plant).order('sku'),
      supabase.from('storage_bins').select('bin_code, zone, storage_location, capacity_units, is_blocked').eq('plant_code', plant).order('bin_code'),
      supabase.from('bin_movements').select('id, sku, movement_type, from_location, to_location, quantity, performed_at').eq('plant_code', plant).order('performed_at', { ascending: false }).limit(100),
    ]);
    const m = (must(maps) as Mapping[]).map((r) => ({ ...r, shelf_qty: num(r.shelf_qty) ?? 0, backstore_qty: num(r.backstore_qty) ?? 0 }));
    const skus = [...new Set(m.map((r) => r.sku))];
    const names = new Map<string, string>();
    for (let i = 0; i < skus.length; i += 300) {
      (must(await supabase.from('material_master').select('sku, description').in('sku', skus.slice(i, i + 300))) as { sku: string; description: string | null }[])
        .forEach((r) => names.set(r.sku, r.description ?? r.sku));
    }
    return { plant, maps: m, bins: must(bins) as Bin[], moves: (must(moves) as Move[]).map((x) => ({ ...x, quantity: num(x.quantity) ?? 0 })), names };
  }, [activeStoreId], { plant: null, maps: [], bins: [], moves: [], names: new Map() }, enabled);

  const binLoad = useMemo(() => {
    const load = new Map<string, number>();
    data.maps.forEach((m) => load.set(m.bin_code, (load.get(m.bin_code) ?? 0) + m.backstore_qty));
    return load;
  }, [data.maps]);

  const rows = data.maps.filter((m) => (filter === 'all' || statusOf(m) === filter)
    && (!q || `${m.sku} ${data.names.get(m.sku) ?? ''} ${m.shelf_location} ${m.bin_code}`.toLowerCase().includes(q.toLowerCase())));

  if (!tenantId) return <NoStore />;

  const submitMove = async () => {
    if (!move || !data.plant) return;
    setBusy(true);
    const { error: e } = await supabase.rpc('record_bin_movement', {
      p_plant: data.plant, p_sku: move.m.sku, p_type: move.type, p_qty: move.type === 'bin_to_bin' ? 0 : Number(move.qty), p_to_bin: move.type === 'bin_to_bin' ? move.toBin : null,
    });
    setBusy(false);
    if (e) { toast({ type: 'error', title: 'Move not recorded', description: e.message }); return; }
    toast({ type: 'success', title: 'Move recorded' });
    setMove(null);
    refresh();
  };

  const saveMapping = async () => {
    if (!newMap || !data.plant) return;
    setBusy(true);
    const { error: e } = await supabase.from('sku_location_map').upsert({
      tenant_id: tenantId, plant_code: data.plant, sku: newMap.sku.trim(), shelf_location: newMap.shelf_location.trim(),
      shelf_capacity: Number(newMap.shelf_capacity), min_shelf_qty: Number(newMap.min_shelf_qty), bin_code: newMap.bin_code,
      shelf_qty: Number(newMap.shelf_qty || 0), backstore_qty: Number(newMap.backstore_qty || 0), uom: newMap.uom || 'EA', updated_at: new Date().toISOString(),
    }, { onConflict: 'tenant_id,plant_code,sku' });
    setBusy(false);
    if (e) { toast({ type: 'error', title: 'Mapping not saved', description: e.message }); return; }
    toast({ type: 'success', title: 'Mapping saved' });
    setNewMap(null);
    refresh();
  };

  const saveBin = async () => {
    if (!newBin || !data.plant) return;
    setBusy(true);
    const { error: e } = await supabase.from('storage_bins').insert({
      tenant_id: tenantId, plant_code: data.plant, bin_code: newBin.bin_code.trim().toUpperCase(), zone: newBin.zone, capacity_units: Number(newBin.capacity_units),
    });
    setBusy(false);
    if (e) { toast({ type: 'error', title: 'Bin not saved', description: e.message }); return; }
    toast({ type: 'success', title: 'Bin added' });
    setNewBin(null);
    refresh();
  };

  const toggleBlock = async (b: Bin) => {
    const { error: e } = await supabase.from('storage_bins').update({ is_blocked: !b.is_blocked }).eq('plant_code', data.plant!).eq('bin_code', b.bin_code);
    if (e) toast({ type: 'error', title: 'Not saved', description: e.message }); else refresh();
  };

  const counts = { refill: data.maps.filter((m) => statusOf(m) === 'refill').length, empty: data.maps.filter((m) => statusOf(m) === 'empty').length };
  const input = 'border border-[#D0D5DD] rounded-[6px] px-2 py-1.5 text-xs';

  return (
    <div className="space-y-5">
      <PageHeader
        title="Back-store"
        subtitle={`${activeStoreName ?? ''} · shelf locations, back-room bins and moves between them`}
        actions={
          <>
            <Button variant="ghost" size="sm" onClick={refresh} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>Refresh</Button>
            <Button variant="secondary" size="sm" disabled={!data.maps.length} leftIcon={<Download className="w-3.5 h-3.5" />}
              onClick={() => downloadCsv(`backstore-${data.plant}.csv`, data.maps.map((m) => ({ sku: m.sku, description: data.names.get(m.sku), shelf: m.shelf_location, shelf_qty: m.shelf_qty, min: m.min_shelf_qty, capacity: m.shelf_capacity, bin: m.bin_code, bin_qty: m.backstore_qty, uom: m.uom, status: STATUS[statusOf(m)].label })))}>
              Export
            </Button>
          </>
        }
      />
      <ErrorBanner error={error} onRetry={refresh} />
      {!loading && enabled && !data.plant && <p className="text-xs text-[#B54708]">This store has no SAP plant code; bins are kept per plant. Set it under Admin → Stores.</p>}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Stat label="Products mapped" value={data.maps.length} />
        <Stat label="Shelves to refill" value={counts.refill} tone={counts.refill ? 'warning' : 'good'} />
        <Stat label="Low shelf, empty bin" value={counts.empty} tone={counts.empty ? 'critical' : 'good'} hint="Needs ordering" />
        <Stat label="Bins" value={data.bins.length} hint={`${data.bins.filter((b) => b.is_blocked).length} blocked`} />
      </div>

      <div className="flex flex-wrap gap-1.5">
        {([['products', `Products (${data.maps.length})`], ['bins', `Bins (${data.bins.length})`], ['moves', 'Recent moves']] as const).map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} className={`px-3 py-1 rounded-full text-[11px] font-semibold border ${tab === k ? 'bg-[#14706B] text-white border-[#14706B]' : 'bg-white text-[#475467] border-[#D0D5DD]'}`}>{l}</button>
        ))}
      </div>

      {loading && !data.maps.length ? <Loading /> : tab === 'products' ? (
        <Card
          title={
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-[#98A2B3] absolute left-2 top-2" />
                <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="SKU, name, shelf or bin" className={`${input} pl-7 w-52`} />
              </div>
              <select value={filter} onChange={(e) => setFilter(e.target.value as 'all' | Status)} className={input} aria-label="Status">
                <option value="all">All</option><option value="refill">Refill shelf</option><option value="empty">Bin empty</option><option value="ok">OK</option>
              </select>
            </div>
          }
          actions={data.plant ? <Button size="sm" leftIcon={<Plus className="w-3.5 h-3.5" />} disabled={!data.bins.length} title={!data.bins.length ? 'Add a bin first' : undefined}
            onClick={() => setNewMap({ sku: '', shelf_location: '', shelf_capacity: '', min_shelf_qty: '', bin_code: data.bins[0]?.bin_code ?? '', shelf_qty: '0', backstore_qty: '0', uom: 'EA' })}>Map product</Button> : null}
        >
          {newMap && (
            <div className="grid grid-cols-2 md:grid-cols-9 gap-2 mb-3">
              <input className={input} placeholder="SKU" value={newMap.sku} onChange={(e) => setNewMap({ ...newMap, sku: e.target.value })} />
              <input className={`${input} md:col-span-2`} placeholder="Shelf location" value={newMap.shelf_location} onChange={(e) => setNewMap({ ...newMap, shelf_location: e.target.value })} />
              <input className={input} type="number" placeholder="Capacity" value={newMap.shelf_capacity} onChange={(e) => setNewMap({ ...newMap, shelf_capacity: e.target.value })} />
              <input className={input} type="number" placeholder="Minimum" value={newMap.min_shelf_qty} onChange={(e) => setNewMap({ ...newMap, min_shelf_qty: e.target.value })} />
              <select className={input} value={newMap.bin_code} onChange={(e) => setNewMap({ ...newMap, bin_code: e.target.value })} aria-label="Bin">
                {data.bins.filter((b) => !b.is_blocked).map((b) => <option key={b.bin_code} value={b.bin_code}>{b.bin_code}</option>)}
              </select>
              <input className={input} type="number" placeholder="On shelf" value={newMap.shelf_qty} onChange={(e) => setNewMap({ ...newMap, shelf_qty: e.target.value })} />
              <input className={input} type="number" placeholder="In bin" value={newMap.backstore_qty} onChange={(e) => setNewMap({ ...newMap, backstore_qty: e.target.value })} />
              <div className="flex gap-1">
                <Button size="sm" isLoading={busy} disabled={!newMap.sku || !newMap.shelf_location || !(Number(newMap.shelf_capacity) >= 0) || newMap.shelf_capacity === ''} onClick={saveMapping}>Save</Button>
                <Button size="sm" variant="ghost" onClick={() => setNewMap(null)}>Cancel</Button>
              </div>
            </div>
          )}
          {rows.length === 0 ? (
            <p className="text-xs text-[#667085] py-4 text-center">{data.maps.length ? 'No products match.' : 'No products mapped yet. Add bins, then map each product to its shelf and bin.'}</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-[11px] uppercase text-[#667085] border-b border-[#EAECF0]">
                    <th className="py-2 pr-3">Product</th><th className="py-2 pr-3">Shelf</th><th className="py-2 pr-3 text-right">On shelf / min / cap</th>
                    <th className="py-2 pr-3">Bin</th><th className="py-2 pr-3 text-right">In bin</th><th className="py-2 pr-3">Status</th><th className="py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F2F4F7]">
                  {rows.map((m) => {
                    const s = statusOf(m);
                    return (
                      <tr key={m.sku}>
                        <td className="py-2 pr-3"><p className="font-semibold">{data.names.get(m.sku) ?? m.sku}</p><p className="font-mono text-[11px] text-[#667085]">{m.sku}</p></td>
                        <td className="py-2 pr-3 font-mono">{m.shelf_location}</td>
                        <td className="py-2 pr-3 text-right font-mono">{m.shelf_qty} / {m.min_shelf_qty} / {m.shelf_capacity} {m.uom}</td>
                        <td className="py-2 pr-3 font-mono">{m.bin_code}</td>
                        <td className="py-2 pr-3 text-right font-mono">{m.backstore_qty}</td>
                        <td className="py-2 pr-3"><Badge status={STATUS[s].badge} size="sm">{STATUS[s].label}</Badge></td>
                        <td className="py-2 text-right whitespace-nowrap">
                          <Button size="sm" variant={s === 'refill' ? 'primary' : 'secondary'} disabled={m.backstore_qty <= 0}
                            onClick={() => setMove({ m, type: 'to_shelf', qty: String(Math.min(m.backstore_qty, Math.max(0, m.shelf_capacity - m.shelf_qty))), toBin: '' })}>To shelf</Button>{' '}
                          <Button size="sm" variant="ghost" disabled={m.shelf_qty <= 0} onClick={() => setMove({ m, type: 'to_backstore', qty: '', toBin: '' })}>To bin</Button>{' '}
                          <Button size="sm" variant="ghost" onClick={() => setMove({ m, type: 'bin_to_bin', qty: '', toBin: data.bins.find((b) => b.bin_code !== m.bin_code && !b.is_blocked)?.bin_code ?? '' })}>Re-slot</Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      ) : tab === 'bins' ? (
        <Card title="Back-room bins" actions={data.plant ? <Button size="sm" leftIcon={<Plus className="w-3.5 h-3.5" />} onClick={() => setNewBin({ bin_code: '', zone: ZONES[0], capacity_units: '' })}>Add bin</Button> : null}>
          {newBin && (
            <div className="flex flex-wrap gap-2 mb-3">
              <input className={input} placeholder="Bin code, e.g. BS-A-01-02" value={newBin.bin_code} onChange={(e) => setNewBin({ ...newBin, bin_code: e.target.value })} />
              <select className={input} value={newBin.zone} onChange={(e) => setNewBin({ ...newBin, zone: e.target.value })} aria-label="Zone">{ZONES.map((z) => <option key={z}>{z}</option>)}</select>
              <input className={input} type="number" min={1} placeholder="Capacity (units)" value={newBin.capacity_units} onChange={(e) => setNewBin({ ...newBin, capacity_units: e.target.value })} />
              <Button size="sm" isLoading={busy} disabled={!newBin.bin_code.trim() || !(Number(newBin.capacity_units) > 0)} onClick={saveBin}>Save</Button>
              <Button size="sm" variant="ghost" onClick={() => setNewBin(null)}>Cancel</Button>
            </div>
          )}
          {data.bins.length === 0 ? <p className="text-xs text-[#667085]">No bins yet.</p> : (
            <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-2">
              {data.bins.map((b) => {
                const used = binLoad.get(b.bin_code) ?? 0;
                const pct = Math.min(100, (used / b.capacity_units) * 100);
                return (
                  <div key={b.bin_code} className={`border rounded-[6px] p-2 text-xs ${b.is_blocked ? 'bg-[#F2F4F7] border-[#D0D5DD]' : 'bg-white border-[#E4E7EC]'}`}>
                    <p className="font-mono font-semibold">{b.bin_code}</p>
                    <p className="text-[11px] text-[#667085]">{b.zone}</p>
                    <div className="h-1.5 bg-[#F2F4F7] rounded mt-1.5"><div className={`h-1.5 rounded ${pct > 90 ? 'bg-[#D92D20]' : 'bg-[#14706B]'}`} style={{ width: `${pct}%` }} /></div>
                    <p className="text-[11px] font-mono mt-1">{used} / {b.capacity_units}</p>
                    <button className="text-[11px] text-[#475467] underline mt-1" onClick={() => toggleBlock(b)}>{b.is_blocked ? 'Unblock' : 'Block'}</button>
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      ) : (
        <Card title="Recent moves">
          {data.moves.length === 0 ? <p className="text-xs text-[#667085]">No moves recorded.</p> : (
            <ul className="divide-y divide-[#F2F4F7] text-xs">
              {data.moves.map((m) => (
                <li key={m.id} className="py-1.5 flex justify-between gap-2">
                  <span><span className="font-semibold">{data.names.get(m.sku) ?? m.sku}</span> · {humanize(m.movement_type)} · {m.from_location} → {m.to_location}</span>
                  <span className="font-mono text-[#667085]">{m.quantity} · {formatAgo(m.performed_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      {move && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" role="dialog" aria-modal="true" aria-label="Move stock">
          <div className="w-full max-w-sm bg-white rounded-[8px] border border-[#E4E7EC] p-4 space-y-3 text-xs">
            <h3 className="text-sm font-semibold">{move.type === 'to_shelf' ? 'Move to shelf' : move.type === 'to_backstore' ? 'Move back to bin' : 'Re-slot to another bin'}</h3>
            <p className="text-[#667085]">{data.names.get(move.m.sku) ?? move.m.sku}: shelf {move.m.shelf_location} has {move.m.shelf_qty} (capacity {move.m.shelf_capacity}); bin {move.m.bin_code} has {move.m.backstore_qty}.</p>
            {move.type === 'bin_to_bin' ? (
              <select className={`${input} w-full`} value={move.toBin} onChange={(e) => setMove({ ...move, toBin: e.target.value })} aria-label="New bin">
                {data.bins.filter((b) => b.bin_code !== move.m.bin_code && !b.is_blocked).map((b) => <option key={b.bin_code} value={b.bin_code}>{b.bin_code} · {b.zone}</option>)}
              </select>
            ) : (
              <input type="number" min={1} autoFocus className={`${input} w-full`} placeholder="Quantity" value={move.qty} onChange={(e) => setMove({ ...move, qty: e.target.value })} />
            )}
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setMove(null)}>Cancel</Button>
              <Button size="sm" isLoading={busy} disabled={move.type === 'bin_to_bin' ? !move.toBin : !(Number(move.qty) > 0)} onClick={submitMove}>Record move</Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
