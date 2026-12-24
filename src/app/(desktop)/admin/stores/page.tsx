'use client';

// /src/app/(desktop)/admin/stores/page.tsx
// Store network, live from stores (SAP plants) with storage locations (SAP
// LGORT, storage_locations), stock and feed freshness per store.
// Administrators maintain store details and storage locations.

import React from 'react';
import { Building, MapPin } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { PageHeader } from '@/components/domain/RoleGuard';
import { MasterTable } from '@/components/domain/MasterTable';
import { ErrorBanner, Loading } from '@/components/ui/Live';
import { supabase } from '@/lib/supabase';
import { fetchPlanning, must, useLive } from '@/lib/live';
import { formatAgo, invokeFunction } from '@/lib/operations';
import { useStoreContext } from '@/hooks/useStoreContext';

const ADMINS = new Set(['system_admin', 'tenant_admin', 'admin', 'integration_admin']);

interface StoreRow { id: string; name: string; sap_plant_code: string | null; country_code: string | null; region_code: string | null; timezone: string | null; is_active: boolean | null; manager_name: string | null }

interface OpeningStockResult {
  dry_run: boolean;
  created: number;
  already_tracked: number;
  unmapped_sap_materials: { count: number; sample: { sap_material: string; sap_qty: number }[] };
  zero_in_sap: number;
  failed: number;
}

// Per store: a dry-run preview waiting for confirmation, or the result of a real run.
interface OpeningStockState { busy: boolean; preview?: OpeningStockResult; done?: OpeningStockResult; error?: string }

import { StoreAlertSettings } from '@/components/domain/StoreAlertSettings';

export default function StoreHierarchyPage() {
  const { tenantId, verifiedRole } = useStoreContext();
  const canEdit = Boolean(verifiedRole && ADMINS.has(verifiedRole));
  const [opening, setOpening] = React.useState<Record<string, OpeningStockState>>({});


  const data = useLive(async () => {
    const [stores, locations, planning] = await Promise.all([
      supabase.from('stores').select('id, name, sap_plant_code, country_code, region_code, timezone, is_active, manager_name').order('name'),
      supabase.from('storage_locations').select('plant_code, code, name').order('code'),
      fetchPlanning(null),
    ]);
    const stats = new Map<string, { skus: number; out: number; last: string | null }>();
    for (const p of planning) {
      const e = stats.get(p.store_id) ?? { skus: 0, out: 0, last: null };
      e.skus += 1;
      if ((p.available_qty ?? 0) <= 0 && (p.forecast_velocity_daily ?? 0) > 0) e.out += 1;
      if (p.last_movement_at && (!e.last || p.last_movement_at > e.last)) e.last = p.last_movement_at;
      stats.set(p.store_id, e);
    }
    return { stores: must(stores) as StoreRow[], locations: must(locations) as { plant_code: string; code: string; name: string }[], stats };
  }, [], { stores: [] as StoreRow[], locations: [] as { plant_code: string; code: string; name: string }[], stats: new Map() }, Boolean(tenantId));

  const { stores, locations, stats } = data.data;

  const runOpeningStock = async (storeId: string, dryRun: boolean) => {
    setOpening((o) => ({ ...o, [storeId]: { busy: true } }));
    const { data: result, error } = await invokeFunction<OpeningStockResult>('erp-opening-stock', { store_id: storeId, dry_run: dryRun });
    if (error || !result) {
      setOpening((o) => ({ ...o, [storeId]: { busy: false, error: error ?? 'No answer from the opening stock function.' } }));
      return;
    }
    setOpening((o) => ({ ...o, [storeId]: dryRun ? { busy: false, preview: result } : { busy: false, done: result } }));
    if (!dryRun) data.refresh();
  };
  const plants = stores.filter((s) => s.sap_plant_code).map((s) => ({ value: s.sap_plant_code as string, label: `${s.sap_plant_code} · ${s.name}` }));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Store Network & Storage Locations"
        subtitle="SAP plants (WERKS) and their storage locations (LGORT), with live stock coverage per store."
        badge={<Badge status="neutral" size="sm">{stores.length} stores</Badge>}
      />
      <ErrorBanner error={data.error} onRetry={data.refresh} />
      {data.loading && stores.length === 0 ? <Loading /> : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {stores.map((s) => {
            const st = stats.get(s.id);
            const locs = locations.filter((l) => l.plant_code === s.sap_plant_code);
            return (
              <div key={s.id} className="op-card p-5 bg-white space-y-3">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs font-bold text-[#14706B] px-2 py-0.5 bg-[#E8F4F3] rounded">{s.sap_plant_code ? `PLANT ${s.sap_plant_code}` : 'NO PLANT CODE'}</span>
                  {s.is_active === false ? <Badge status="critical" size="sm">Inactive</Badge> : <Badge status="healthy" size="sm">Active</Badge>}
                </div>
                <div>
                  <h3 className="text-sm font-bold text-[#101828] flex items-center gap-1.5"><Building className="w-4 h-4 text-[#667085]" /> {s.name}</h3>
                  <p className="text-xs text-[#667085] flex items-center gap-1"><MapPin className="w-3 h-3" /> {[s.region_code, s.country_code].filter(Boolean).join(', ') || 'Location not set'}{s.timezone ? ` · ${s.timezone}` : ''}</p>
                  {s.manager_name && <p className="text-xs text-[#667085]">Manager: {s.manager_name}</p>}
                </div>
                <div className="grid grid-cols-3 gap-2 text-center text-xs">
                  <div className="bg-[#F9FAFB] rounded p-1.5"><div className="font-mono font-bold">{st?.skus ?? 0}</div><div className="text-2xs text-[#667085]">SKUs</div></div>
                  <div className="bg-[#F9FAFB] rounded p-1.5"><div className={`font-mono font-bold ${st?.out ? 'text-[#B42318]' : ''}`}>{st?.out ?? 0}</div><div className="text-2xs text-[#667085]">out of stock</div></div>
                  <div className="bg-[#F9FAFB] rounded p-1.5"><div className="font-mono font-bold">{st?.last ? formatAgo(st.last) : '—'}</div><div className="text-2xs text-[#667085]">last movement</div></div>
                </div>
                {canEdit && s.sap_plant_code && (() => {
                  const o = opening[s.id];
                  return (
                    <div className="space-y-2 pt-2 border-t border-[#EAECF0]">
                      <span className="text-2xs font-semibold text-[#667085] block ">Opening stock</span>
                      {!o?.preview && (
                        <button type="button" disabled={o?.busy} onClick={() => runOpeningStock(s.id, true)}
                          className="text-xs font-semibold px-3 py-1.5 rounded border border-[#14706B] text-[#14706B] hover:bg-[#E8F4F3] disabled:opacity-50">
                          {o?.busy ? 'Reading SAP…' : 'Load opening stock from SAP'}
                        </button>
                      )}
                      {o?.error && <p className="text-xs text-[#B42318]">{o.error}</p>}
                      {o?.preview && (
                        <div className="space-y-2 text-xs text-[#344054]">
                          <p><b>{o.preview.created}</b> items will get SAP&apos;s stock as their starting figure. <b>{o.preview.already_tracked}</b> items SmartStock already tracks are left alone. <b>{o.preview.zero_in_sap}</b> have no stock in SAP. <b>{o.preview.unmapped_sap_materials.count}</b> SAP materials are not in SmartStock.</p>
                          <div className="flex gap-2">
                            <button type="button" disabled={o.busy || o.preview.created === 0} onClick={() => runOpeningStock(s.id, false)}
                              className="font-semibold px-3 py-1.5 rounded bg-[#14706B] text-white disabled:opacity-50">
                              {o.busy ? 'Loading…' : `Load ${o.preview.created} items`}
                            </button>
                            <button type="button" disabled={o.busy} onClick={() => setOpening((x) => ({ ...x, [s.id]: { busy: false } }))}
                              className="font-semibold px-3 py-1.5 rounded border border-[#D0D5DD] text-[#344054]">Cancel</button>
                          </div>
                        </div>
                      )}
                      {o?.done && (
                        <p className="text-xs text-[#344054]">
                          Loaded {o.done.created} items from SAP; {o.done.already_tracked} were already tracked and not touched.
                          {o.done.failed > 0 ? ` ${o.done.failed} failed; run it again to retry them.` : ''} Figures appear within a minute, once the projection worker has processed them.
                        </p>
                      )}
                    </div>
                  );
                })()}
                <div className="space-y-1 pt-2 border-t border-[#EAECF0]">
                  <span className="text-2xs font-semibold text-[#667085] block ">Storage locations</span>
                  {locs.length === 0 ? <p className="text-xs text-[#667085]">None set up.</p> : locs.map((l) => (
                    <div key={l.code} className="text-xs font-mono text-[#344054] bg-[#F9FAFB] px-2 py-1 rounded border border-[#EAECF0]">{l.code} · {l.name}</div>
                  ))}
                </div>
              </div>
            );
          })}
          {stores.length === 0 && <div className="op-card bg-white p-6 text-xs text-[#667085]">No stores yet. Stores are created by the SAP master-data sync, or by an administrator below.</div>}
        </div>
      )}

      {canEdit && <StoreAlertSettings stores={stores} />}

      <MasterTable title="Stores" table="stores" module="org" canEdit={canEdit} onChanged={data.refresh} orderBy="name"
        columns={[
          { key: 'id', label: 'ID', pk: true, generated: true },
          { key: 'name', label: 'Name', required: true },
          { key: 'sap_plant_code', label: 'SAP plant', placeholder: '1001' },
          { key: 'country_code', label: 'Country', placeholder: 'NL' },
          { key: 'region_code', label: 'Region', placeholder: 'NL: noord, midden or zuid' },
          { key: 'timezone', label: 'Time zone', placeholder: 'Europe/Amsterdam' },
          { key: 'manager_name', label: 'Manager' },
          { key: 'is_active', label: 'Active', type: 'bool' },
        ]} />
      <MasterTable title="Storage locations" table="storage_locations" module="org" canEdit={canEdit} onChanged={data.refresh}
        columns={[
          { key: 'plant_code', label: 'Plant', pk: true, options: plants },
          { key: 'code', label: 'LGORT', pk: true, placeholder: '0001' },
          { key: 'name', label: 'Name', required: true },
          { key: 'warehouse', label: 'Warehouse' },
          // One per plant (enforced by 0890). Approved count differences are
          // posted to SAP against this location; without it the SAP
          // connection's default storage location is used.
          { key: 'is_sales_location', label: 'Sales floor (count postings)', type: 'bool' },
        ]} />
    </div>
  );
}
