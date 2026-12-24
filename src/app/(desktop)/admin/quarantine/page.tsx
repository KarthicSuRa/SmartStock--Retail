'use client';

// /src/app/(desktop)/admin/quarantine/page.tsx
// POS identity quarantine, live. A POS transaction whose product, location or
// unit of measure has no mapping is parked (pos_identity_quarantine +
// pos_quarantined_events) instead of guessing. Here an administrator adds the
// missing mapping and replays the parked transactions through
// pos-replay-quarantine, or ignores an identifier that is not stock.

import { translateString } from '@/i18n/runtime';
import React, { useEffect, useState } from 'react';
import { Database, Play, Search, X } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { ErrorBanner, Loading } from '@/components/ui/Live';
import { useToast } from '@/hooks/useToast';
import { useStoreContext } from '@/hooks/useStoreContext';
import { supabase } from '@/lib/supabase';
import { must, useLive } from '@/lib/live';
import { formatAgo, invokeFunction } from '@/lib/operations';
import { logActivity } from '@/lib/activity-log';

const ADMINS = new Set(['system_admin', 'tenant_admin', 'admin', 'integration_admin']);
const TYPE_LABEL: Record<string, string> = {
  PRODUCT_MAPPING_REQUIRED: 'Unknown product',
  LOCATION_MAPPING_REQUIRED: 'Unknown location',
  UOM_MAPPING_REQUIRED: 'Unknown unit of measure',
};

interface Item {
  id: string; pos_config_id: string; quarantine_type: string; external_id: string; source_system: string;
  occurrence_count: number; suggested_target_id: string | null; status: string; first_seen_at: string; last_seen_at: string;
}

export default function QuarantinePage() {
  const { tenantId, verifiedRole } = useStoreContext();
  const canEdit = Boolean(verifiedRole && ADMINS.has(verifiedRole));
  const { toast } = useToast();
  const [status, setStatus] = useState<'PENDING' | 'RESOLVED' | 'IGNORED'>('PENDING');
  const [active, setActive] = useState<Item | null>(null);

  const data = useLive(async () => {
    const [items, events, configs, stores] = await Promise.all([
      supabase.from('pos_identity_quarantine').select('id, pos_config_id, quarantine_type, external_id, source_system, occurrence_count, suggested_target_id, status, first_seen_at, last_seen_at')
        .eq('status', status).order('occurrence_count', { ascending: false }).limit(500),
      supabase.from('pos_quarantined_events').select('quarantine_id').eq('replay_status', 'PENDING').limit(10000),
      supabase.from('pos_configurations').select('id, pos_name, pos_type, store_id'),
      supabase.from('stores').select('id, name, sap_plant_code').order('name'),
    ]);
    const parked = new Map<string, number>();
    for (const e of must(events) as { quarantine_id: string }[]) parked.set(e.quarantine_id, (parked.get(e.quarantine_id) ?? 0) + 1);
    return {
      items: must(items) as Item[],
      parked,
      configs: must(configs) as { id: string; pos_name: string | null; pos_type: string; store_id: string }[],
      stores: must(stores) as { id: string; name: string; sap_plant_code: string | null }[],
    };
  }, [status], { items: [] as Item[], parked: new Map<string, number>(), configs: [] as any[], stores: [] as any[] }, Boolean(tenantId));

  const { items, parked, configs, stores } = data.data;
  const configName = (id: string) => { const c = configs.find((x) => x.id === id); return c ? c.pos_name || c.pos_type : '—'; };

  const replay = async (item: Item) => {
    const { data: res, error } = await invokeFunction<{ status: string; replayed_count?: number; still_quarantined_count?: number; failed_count?: number }>('pos-replay-quarantine', { quarantine_id: item.id });
    if (error) { toast({ type: 'error', title: 'Replay failed', description: error }); return false; }
    const n = res?.replayed_count ?? 0;
    toast({
      type: res?.status === 'resolved' ? 'success' : 'warning',
      title: res?.status === 'resolved' ? `Resolved: ${n} transaction${n === 1 ? '' : 's'} applied` : `${n} applied, some still waiting`,
      description: res?.status === 'resolved' ? undefined : res?.failed_count ? `${res.failed_count} transaction(s) failed to apply; see the transaction log.` : 'Another identifier in these transactions still needs a mapping.',
    });
    logActivity({ module: 'pos', action: 'Quarantine replayed', entity: `${item.source_system} ${item.external_id}`, status: res?.status === 'resolved' ? 'success' : 'warning', ref: item.id });
    data.refresh();
    return true;
  };

  const ignore = async (item: Item) => {
    if (!window.confirm(translateString(`Ignore ${item.external_id}? Its parked transactions stay unapplied.`))) return;
    const { data: rows, error } = await supabase.from('pos_identity_quarantine').update({ status: 'IGNORED' }).eq('id', item.id).select('id');
    if (error || !rows?.length) { toast({ type: 'error', title: 'Not changed', description: error?.message ?? 'Only an administrator can do this.' }); return; }
    logActivity({ module: 'pos', action: 'Quarantine ignored', entity: `${item.source_system} ${item.external_id}`, status: 'warning', ref: item.id });
    data.refresh();
  };

  return (
    <div className="space-y-6">
      <div className="op-card p-6 bg-white border-l-4 border-l-[#B54708] space-y-1">
        <div className="flex items-center gap-2"><Badge status={status === 'PENDING' && items.length ? 'warning' : 'neutral'} size="sm">{status === 'PENDING' ? `${items.length} waiting` : status.toLowerCase()}</Badge></div>
        <h1 className="text-xl font-bold text-[#101828] tracking-tight flex items-center gap-2"><Database className="w-5 h-5 text-[#B54708]" /> POS Identity Quarantine</h1>
        <p className="text-xs text-[#475467]">POS transactions with an identifier SmartStock cannot map are parked here instead of changing stock. Add the mapping, then the parked transactions are replayed.</p>
      </div>
      <div className="flex gap-2 text-xs">
        {(['PENDING', 'RESOLVED', 'IGNORED'] as const).map((s) => (
          <button key={s} onClick={() => setStatus(s)} className={`px-3 h-8 rounded-lg border font-semibold ${status === s ? 'bg-[#14706B] text-white border-[#14706B]' : 'bg-white border-[#D0D5DD] text-[#344054]'}`}>{s === 'PENDING' ? 'Waiting' : s === 'RESOLVED' ? 'Resolved' : 'Ignored'}</button>
        ))}
      </div>
      <ErrorBanner error={data.error} onRetry={data.refresh} />
      {data.loading && items.length === 0 ? <Loading /> : (
        <div className="op-card bg-white overflow-x-auto">
          <table className="w-full text-xs min-w-[860px]">
            <thead>
              <tr className="bg-[#F9FAFB] text-[#667085] border-b border-[#EAECF0]">
                <th className="py-2.5 px-3 text-start font-semibold">Identifier</th>
                <th className="py-2.5 px-3 text-start font-semibold">Problem</th>
                <th className="py-2.5 px-3 text-start font-semibold">POS feed</th>
                <th className="py-2.5 px-3 text-end font-semibold">Seen</th>
                <th className="py-2.5 px-3 text-end font-semibold">Parked transactions</th>
                <th className="py-2.5 px-3 text-start font-semibold">Last seen</th>
                <th className="py-2.5 px-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EAECF0]">
              {items.map((it) => (
                <tr key={it.id}>
                  <td className="py-2.5 px-3"><div className="font-mono font-semibold text-[#101828]">{it.external_id}</div><div className="text-2xs text-[#667085]">{it.source_system}{it.suggested_target_id ? ` · suggestion: ${it.suggested_target_id}` : ''}</div></td>
                  <td className="py-2.5 px-3">{TYPE_LABEL[it.quarantine_type] ?? it.quarantine_type}</td>
                  <td className="py-2.5 px-3 text-[#475467]">{configName(it.pos_config_id)}</td>
                  <td className="py-2.5 px-3 text-end font-mono">{it.occurrence_count}×</td>
                  <td className="py-2.5 px-3 text-end font-mono">{parked.get(it.id) ?? 0}</td>
                  <td className="py-2.5 px-3 text-[#667085]">{formatAgo(it.last_seen_at)}</td>
                  <td className="py-2.5 px-3 text-end whitespace-nowrap">
                    {canEdit && status === 'PENDING' && (
                      <>
                        <button onClick={() => setActive(it)} className="text-[#14706B] font-semibold hover:underline">Map</button>
                        <button onClick={() => ignore(it)} className="ms-3 text-[#667085] hover:underline">Ignore</button>
                      </>
                    )}
                    {canEdit && status !== 'PENDING' && (parked.get(it.id) ?? 0) > 0 && (
                      <button onClick={() => replay(it)} className="inline-flex items-center gap-1 text-[#14706B] font-semibold"><Play className="w-3 h-3" /> Replay</button>
                    )}
                  </td>
                </tr>
              ))}
              {items.length === 0 && <tr><td colSpan={7} className="py-8 text-center text-[#667085]">{status === 'PENDING' ? 'Nothing waiting: every POS identifier is mapped.' : 'None.'}</td></tr>}
            </tbody>
          </table>
        </div>
      )}
      {!canEdit && <p className="text-2xs text-[#667085]">Only administrators can add mappings and replay transactions.</p>}

      <UnknownBarcodes canEdit={canEdit} stores={stores} />

      {active && (
        <MapDialog item={active} stores={stores} tenantId={tenantId!} onCancel={() => setActive(null)}
          onMapped={async () => { const item = active; setActive(null); await replay(item); }} />
      )}
    </div>
  );
}

function MapDialog({ item, stores, tenantId, onCancel, onMapped }: {
  item: Item; stores: { id: string; name: string; sap_plant_code: string | null }[]; tenantId: string; onCancel: () => void; onMapped: () => Promise<void>;
}) {
  const [query, setQuery] = useState(item.suggested_target_id ?? '');
  const [matches, setMatches] = useState<{ id: string; sku: string; description: string | null; base_uom: string | null }[]>([]);
  const [material, setMaterial] = useState<{ id: string; sku: string; description: string | null; base_uom: string | null } | null>(null);
  const [idType, setIdType] = useState('BARCODE');
  const [storeId, setStoreId] = useState('');
  const [factor, setFactor] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const needsMaterial = item.quarantine_type !== 'LOCATION_MAPPING_REQUIRED';

  useEffect(() => {
    if (!needsMaterial || query.trim().length < 2) { setMatches([]); return; }
    const q = query.trim().replace(/[%,()]/g, '');
    const t = setTimeout(async () => {
      const { data } = await supabase.from('material_master').select('id, sku, description, base_uom').or(`sku.ilike.%${q}%,description.ilike.%${q}%,ean_gtin.eq.${q}`).limit(10);
      setMatches((data ?? []) as any);
    }, 250);
    return () => clearTimeout(t);
  }, [query, needsMaterial]);

  const save = async () => {
    setBusy(true);
    setError(null);
    let res: { error: { message: string } | null; data: unknown[] | null };
    if (item.quarantine_type === 'PRODUCT_MAPPING_REQUIRED') {
      res = await supabase.from('pos_product_identity_map').upsert({ tenant_id: tenantId, smartstock_sku: material!.sku, sap_material_id: material!.id, source_system: item.source_system, external_id: item.external_id, id_type: idType, is_active: true }, { onConflict: 'tenant_id,source_system,external_id' }).select('id') as any;
    } else if (item.quarantine_type === 'LOCATION_MAPPING_REQUIRED') {
      res = await supabase.from('pos_location_identity_map').upsert({ tenant_id: tenantId, smartstock_location_id: storeId, source_system: item.source_system, external_location_id: item.external_id }, { onConflict: 'tenant_id,source_system,external_location_id' }).select('id') as any;
    } else {
      res = await supabase.from('pos_uom_conversions').upsert({ tenant_id: tenantId, sku: material!.sku, source_uom: item.external_id, base_uom: material!.base_uom ?? 'EA', factor: Number(factor) }, { onConflict: 'tenant_id,sku,source_uom' }).select('id') as any;
    }
    setBusy(false);
    if (res.error) { setError(res.error.message); return; }
    if (!res.data?.length) { setError('Not saved: only an administrator can add mappings.'); return; }
    logActivity({ module: 'pos', action: 'POS mapping added', entity: `${item.source_system} ${item.external_id} → ${material?.sku ?? stores.find((s) => s.id === storeId)?.name}`, status: 'success', ref: item.id });
    await onMapped();
  };

  const valid = item.quarantine_type === 'LOCATION_MAPPING_REQUIRED' ? Boolean(storeId)
    : item.quarantine_type === 'UOM_MAPPING_REQUIRED' ? Boolean(material) && Number(factor) > 0 : Boolean(material);

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" role="dialog" aria-modal="true">
      <div className="bg-white rounded-xl w-full max-w-lg p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold">Map <span className="font-mono">{item.external_id}</span></h2>
          <button onClick={onCancel} aria-label="Close"><X className="w-4 h-4 text-[#667085]" /></button>
        </div>
        <p className="text-xs text-[#475467]">{TYPE_LABEL[item.quarantine_type]} from {item.source_system}. After saving, the parked transactions are replayed.</p>
        {needsMaterial && (
          <div className="space-y-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 absolute start-2.5 top-2.5 text-[#667085]" />
              <input value={query} onChange={(e) => { setQuery(e.target.value); setMaterial(null); }} placeholder="Search SKU, description or EAN" className="ps-8 pe-3 py-2 w-full border border-[#D0D5DD] rounded-lg text-xs" />
            </div>
            {material ? <p className="text-xs text-[#067647] font-semibold">{material.sku} · {material.description}</p> : (
              <ul className="border border-[#EAECF0] rounded divide-y divide-[#F2F4F7] max-h-48 overflow-y-auto text-xs">
                {matches.map((m) => <li key={m.id}><button onClick={() => setMaterial(m)} className="w-full text-start px-2 py-1.5 hover:bg-[#F9FAFB]"><span className="font-mono">{m.sku}</span> · {m.description}</button></li>)}
                {query.trim().length >= 2 && matches.length === 0 && <li className="px-2 py-1.5 text-[#667085]">No match.</li>}
              </ul>
            )}
          </div>
        )}
        {item.quarantine_type === 'PRODUCT_MAPPING_REQUIRED' && (
          <label className="block text-xs font-semibold">Identifier type
            <select value={idType} onChange={(e) => setIdType(e.target.value)} className="mt-1 w-full px-2 py-2 border border-[#D0D5DD] rounded-lg text-xs bg-white">
              {['BARCODE', 'SKU', 'VARIANT_ID', 'PLU', 'CATALOG_ID'].map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </label>
        )}
        {item.quarantine_type === 'LOCATION_MAPPING_REQUIRED' && (
          <label className="block text-xs font-semibold">Store
            <select value={storeId} onChange={(e) => setStoreId(e.target.value)} className="mt-1 w-full px-2 py-2 border border-[#D0D5DD] rounded-lg text-xs bg-white">
              <option value="">Choose…</option>
              {stores.map((s) => <option key={s.id} value={s.id}>{s.sap_plant_code ? `${s.sap_plant_code} · ` : ''}{s.name}</option>)}
            </select>
          </label>
        )}
        {item.quarantine_type === 'UOM_MAPPING_REQUIRED' && (
          <label className="block text-xs font-semibold">1 {item.external_id} = how many {material?.base_uom ?? 'base units'}?
            <input type="number" min={0} value={factor} onChange={(e) => setFactor(e.target.value)} className="mt-1 w-full px-3 py-2 border border-[#D0D5DD] rounded-lg text-xs" />
          </label>
        )}
        <ErrorBanner error={error} />
        <div className="flex justify-end gap-2">
          <button onClick={onCancel} className="px-3 h-9 rounded-lg border border-[#D0D5DD] text-xs font-semibold">Cancel</button>
          <button onClick={save} disabled={!valid || busy} className="px-3 h-9 rounded-lg bg-[#14706B] text-white text-xs font-semibold disabled:opacity-40">{busy ? 'Saving…' : 'Save and replay'}</button>
        </div>
      </div>
    </div>
  );
}

const BARCODE_TYPE: Record<string, string> = { EAN_13: 'EAN13', EAN13: 'EAN13', EAN_8: 'EAN8', UPC_A: 'UPCA', UPC_E: 'UPCA', CODE_128: 'CODE128', CODE_39: 'CODE39', QR_CODE: 'QR', DATA_MATRIX: 'DATAMATRIX', GS1: 'GS1_128', ITF: 'ITF14' };
const ALIAS_TYPES = ['PRIMARY_GTIN', 'CASE_GTIN', 'INNER_PACK', 'DISPLAY_UNIT', 'SUPPLIER_CODE', 'INTERNAL_SKU'];

/** Codes scanned on the floor that matched nothing (unknown_barcodes). */
function UnknownBarcodes({ canEdit, stores }: { canEdit: boolean; stores: { id: string; name: string }[] }) {
  const { tenantId, userId } = useStoreContext();
  const { toast } = useToast();
  const [linking, setLinking] = useState<{ id: string; scanned_barcode: string; scanned_barcode_type: string | null } | null>(null);
  const rows = useLive(async () => must(await supabase.from('unknown_barcodes')
    .select('id, store_id, scanned_barcode, scanned_barcode_type, scanned_at, context').eq('status', 'open').order('scanned_at', { ascending: false }).limit(300)) as any[],
  [], [] as any[], Boolean(tenantId));

  const close = async (id: string, status: 'identified' | 'rejected', materialId: string | null) => {
    const { error } = await supabase.from('unknown_barcodes').update({ status, resolved_material_id: materialId, resolved_by: userId, resolved_at: new Date().toISOString() }).eq('id', id);
    if (error) { toast({ type: 'error', title: 'Not updated', description: error.message }); return false; }
    rows.refresh();
    return true;
  };

  // Several scans of the same code are one item to resolve.
  const grouped = Array.from(rows.data.reduce((m: Map<string, any[]>, r: any) => m.set(r.scanned_barcode, [...(m.get(r.scanned_barcode) ?? []), r]), new Map<string, any[]>()));

  return (
    <div className="space-y-2">
      <h2 className="text-xs font-semibold text-[#475467]">Unknown barcodes scanned on the floor ({grouped.length})</h2>
      <ErrorBanner error={rows.error} onRetry={rows.refresh} />
      <div className="op-card bg-white overflow-x-auto">
        <table className="w-full text-xs min-w-[640px]">
          <thead>
            <tr className="bg-[#F9FAFB] text-[#667085] border-b border-[#EAECF0]">
              <th className="py-2 px-3 text-start font-semibold">Barcode</th>
              <th className="py-2 px-3 text-start font-semibold">Stores</th>
              <th className="py-2 px-3 text-end font-semibold">Scans</th>
              <th className="py-2 px-3 text-start font-semibold">Last scanned</th>
              <th className="py-2 px-3" />
            </tr>
          </thead>
          <tbody className="divide-y divide-[#EAECF0]">
            {grouped.map(([code, list]) => (
              <tr key={code}>
                <td className="py-2 px-3 font-mono font-semibold">{code}<div className="text-2xs font-sans font-normal text-[#667085]">{list[0].scanned_barcode_type ?? ''}</div></td>
                <td className="py-2 px-3 text-[#475467]">{Array.from(new Set(list.map((r: any) => stores.find((s) => s.id === r.store_id)?.name ?? '—'))).join(', ')}</td>
                <td className="py-2 px-3 text-end font-mono">{list.length}</td>
                <td className="py-2 px-3 text-[#667085]">{formatAgo(list[0].scanned_at)}</td>
                <td className="py-2 px-3 text-end whitespace-nowrap">
                  {canEdit && (
                    <>
                      <button onClick={() => setLinking(list[0])} className="text-[#14706B] font-semibold hover:underline">Link to product</button>
                      <button onClick={async () => { for (const r of list) await close(r.id, 'rejected', null); }} className="ms-3 text-[#667085] hover:underline">Not a product</button>
                    </>
                  )}
                </td>
              </tr>
            ))}
            {grouped.length === 0 && <tr><td colSpan={5} className="py-6 text-center text-[#667085]">No unknown barcodes reported.</td></tr>}
          </tbody>
        </table>
      </div>
      {linking && (
        <LinkBarcodeDialog code={linking.scanned_barcode} format={linking.scanned_barcode_type} tenantId={tenantId!} onCancel={() => setLinking(null)}
          onLinked={async (materialId) => {
            const list = rows.data.filter((r: any) => r.scanned_barcode === linking.scanned_barcode);
            for (const r of list) await close(r.id, 'identified', materialId);
            setLinking(null);
            toast({ type: 'success', title: 'Barcode linked', description: 'Scanning it now finds the product.' });
          }} />
      )}
    </div>
  );
}

function LinkBarcodeDialog({ code, format, tenantId, onCancel, onLinked }: { code: string; format: string | null; tenantId: string; onCancel: () => void; onLinked: (materialId: string) => Promise<void> }) {
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<{ id: string; sku: string; description: string | null }[]>([]);
  const [material, setMaterial] = useState<{ id: string; sku: string; description: string | null } | null>(null);
  const [aliasType, setAliasType] = useState('SUPPLIER_CODE');
  const [multiplier, setMultiplier] = useState('1');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (query.trim().length < 2) { setMatches([]); return; }
    const q = query.trim().replace(/[%,()]/g, '');
    const t = setTimeout(async () => {
      const { data } = await supabase.from('material_master').select('id, sku, description').or(`sku.ilike.%${q}%,description.ilike.%${q}%`).limit(10);
      setMatches((data ?? []) as any);
    }, 250);
    return () => clearTimeout(t);
  }, [query]);

  const save = async () => {
    if (!material) return;
    setBusy(true);
    const { data, error: e } = await supabase.from('barcode_aliases').insert({
      tenant_id: tenantId, material_id: material.id, barcode: code, barcode_type: BARCODE_TYPE[format ?? ''] ?? 'CODE128',
      alias_type: aliasType, quantity_multiplier: Math.max(1, Math.round(Number(multiplier) || 1)), is_variable_weight: false, is_active: true,
    }).select('id');
    setBusy(false);
    if (e) { setError(e.code === '23505' ? 'This barcode is already linked to a product.' : e.message); return; }
    if (!data?.length) { setError('Not saved: only an administrator can link barcodes.'); return; }
    logActivity({ module: 'inventory', action: 'Barcode linked', entity: `${code} → ${material.sku}`, status: 'success' });
    await onLinked(material.id);
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" role="dialog" aria-modal="true">
      <div className="bg-white rounded-xl w-full max-w-lg p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold">Link <span className="font-mono">{code}</span></h2>
          <button onClick={onCancel} aria-label="Close"><X className="w-4 h-4 text-[#667085]" /></button>
        </div>
        <input value={query} onChange={(e) => { setQuery(e.target.value); setMaterial(null); }} placeholder="Search SKU or description" className="w-full px-3 py-2 border border-[#D0D5DD] rounded-lg text-xs" />
        {material ? <p className="text-xs text-[#067647] font-semibold">{material.sku} · {material.description}</p> : (
          <ul className="border border-[#EAECF0] rounded divide-y divide-[#F2F4F7] max-h-48 overflow-y-auto text-xs">
            {matches.map((m) => <li key={m.id}><button onClick={() => setMaterial(m)} className="w-full text-start px-2 py-1.5 hover:bg-[#F9FAFB]"><span className="font-mono">{m.sku}</span> · {m.description}</button></li>)}
          </ul>
        )}
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs font-semibold">Barcode is a
            <select value={aliasType} onChange={(e) => setAliasType(e.target.value)} className="mt-1 w-full px-2 py-2 border border-[#D0D5DD] rounded-lg text-xs bg-white">
              {ALIAS_TYPES.map((t) => <option key={t} value={t}>{t.replace(/_/g, ' ').toLowerCase()}</option>)}
            </select>
          </label>
          <label className="text-xs font-semibold">Units per scan
            <input type="number" min={1} value={multiplier} onChange={(e) => setMultiplier(e.target.value)} className="mt-1 w-full px-3 py-2 border border-[#D0D5DD] rounded-lg text-xs" />
          </label>
        </div>
        <ErrorBanner error={error} />
        <div className="flex justify-end gap-2">
          <button onClick={onCancel} className="px-3 h-9 rounded-lg border border-[#D0D5DD] text-xs font-semibold">Cancel</button>
          <button onClick={save} disabled={!material || busy} className="px-3 h-9 rounded-lg bg-[#14706B] text-white text-xs font-semibold disabled:opacity-40">{busy ? 'Saving…' : 'Link barcode'}</button>
        </div>
      </div>
    </div>
  );
}
