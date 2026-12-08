'use client';

// /src/app/(desktop)/shelf-health/page.tsx
// Shelf availability for the active store, from data rather than camera
// images:
//   1. Probably empty shelf: SmartStock shows sellable stock, the item normally
//      sells, but no sale has been recorded for far longer than usual. The
//      stock is likely in the back room, misplaced or not really there.
//   2. Shelf refill due: the shelf is below its minimum and the back room has
//      stock (shelf/back-room quantities from the bin mapping).
// Each finding can be sent to the floor as a store task.

import React, { useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useToast } from '@/hooks/useToast';
import { Button } from '@/components/ui/Button';
import { PageHeader, ErrorBanner, Stat, Card, NoStore, Loading } from '@/components/ui/Live';
import { useLive, fetchAllRows, fetchPlanning, fetchStorePlant, must, num, qty, eur, PlanningRow } from '@/lib/live';
import { formatAgo } from '@/lib/operations';
import { RefreshCw } from 'lucide-react';

interface Silent { row: PlanningRow; lastSale: string | null; hoursSilent: number; expectedHours: number; lostPerDay: number | null }
interface Refill { sku: string; shelf_location: string | null; bin_code: string | null; shelf_qty: number | null; min_shelf_qty: number | null; backstore_qty: number | null; suggested_move_qty: number | null }

/** At least this many usual gaps between sales, and never less than a day. */
const SILENCE_FACTOR = 4;

export default function ShelfHealthPage() {
  const { tenantId, activeStoreId, activeStoreName, userId } = useStoreContext();
  const { toast } = useToast();
  const [sent, setSent] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const enabled = Boolean(tenantId && activeStoreId);

  const { data, loading, error, refresh } = useLive(async () => {
    const since = new Date(Date.now() - 14 * 86400_000).toISOString();
    const [planning, sales, plant] = await Promise.all([
      fetchPlanning(activeStoreId),
      fetchAllRows<{ material_id: string; business_timestamp: string }>((from, to) => supabase.from('inventory_events')
        .select('material_id, business_timestamp').eq('location_id', activeStoreId!).eq('event_type', 'SALE')
        .gte('business_timestamp', since).order('business_timestamp', { ascending: false }).range(from, to) as any, 50_000),
      fetchStorePlant(activeStoreId!),
    ]);
    const lastSale = new Map<string, string>();
    for (const s of sales) if (s.material_id && !lastSale.has(s.material_id)) lastSale.set(s.material_id, s.business_timestamp);

    const now = Date.now();
    const silent: Silent[] = [];
    for (const r of planning) {
      const v = r.forecast_velocity_daily;
      if (v == null || v < 0.5 || (r.available_qty ?? 0) <= 0) continue;
      const expectedHours = 24 / v;
      const last = lastSale.get(r.material_id) ?? null;
      const hoursSilent = last ? (now - Date.parse(last)) / 3600_000 : 14 * 24;
      if (hoursSilent >= Math.max(24, SILENCE_FACTOR * expectedHours)) {
        silent.push({ row: r, lastSale: last, hoursSilent, expectedHours, lostPerDay: r.unit_cost != null ? v * r.unit_cost : null });
      }
    }
    silent.sort((a, b) => (b.lostPerDay ?? 0) - (a.lostPerDay ?? 0) || b.hoursSilent - a.hoursSilent);

    const refills = plant
      ? must(await supabase.from('v_shelf_replenishment_due')
        .select('sku, shelf_location, bin_code, shelf_qty, min_shelf_qty, backstore_qty, suggested_move_qty')
        .eq('plant_code', plant).order('sku')) as Refill[]
      : [];
    return { silent, refills, plant, tracked: planning.length };
  }, [activeStoreId], { silent: [] as Silent[], refills: [] as Refill[], plant: null as string | null, tracked: 0 }, enabled);

  if (!tenantId) return <NoStore />;

  const sendTask = async (key: string, title: string, sku: string, taskType: 'count' | 'bin_movement', location?: string | null) => {
    if (!data.plant) {
      toast({ type: 'error', title: 'This store has no SAP plant code', description: 'Store tasks are keyed by plant. Set it under Admin → Stores.' });
      return;
    }
    setBusy(key);
    const { error: e } = await supabase.from('store_tasks').insert({
      tenant_id: tenantId, plant_code: data.plant, title, task_type: taskType, priority: 'high',
      sku, location: location ?? null, created_by: userId, created_source: 'replenishment',
    });
    setBusy(null);
    if (e) toast({ type: 'error', title: 'Task not created', description: e.message });
    else { setSent((s) => new Set(s).add(key)); toast({ type: 'success', title: 'Task sent to the floor', description: title }); }
  };

  const lost = data.silent.reduce((s, x) => s + (x.lostPerDay ?? 0), 0);

  return (
    <div className="space-y-5">
      <PageHeader
        title="Shelf availability"
        subtitle={`${activeStoreName ?? ''} · items that should be selling but are not, and shelves due a refill from the back room`}
        actions={<Button variant="ghost" size="sm" onClick={refresh} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>Refresh</Button>}
      />
      <ErrorBanner error={error} onRetry={refresh} />

      <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
        <Stat label="Probably empty on shelf" value={data.silent.length} tone={data.silent.length ? 'warning' : 'good'} hint={`of ${data.tracked} items tracked`} />
        <Stat label="Sales at risk per day" value={eur(lost)} hint="Usual daily sales × price" tone={lost ? 'warning' : 'neutral'} />
        <Stat label="Shelf refills due" value={data.refills.length} />
      </div>

      <Card title="Probably empty on the shelf">
        <p className="text-[11px] text-[#667085] mb-3">
          SmartStock shows sellable stock, but no sale for at least {SILENCE_FACTOR}× the usual time between sales (and at least a day).
          Ask the floor to check the shelf; a count fixes the stock if it is not there.
        </p>
        {loading && !data.silent.length ? <Loading /> : data.silent.length === 0 ? (
          <p className="text-xs text-[#667085]">Every item that usually sells has sold recently.</p>
        ) : (
          <ul className="divide-y divide-[#F2F4F7] text-xs">
            {data.silent.slice(0, 100).map((s) => {
              const key = `check-${s.row.material_id}`;
              return (
                <li key={key} className="py-2 flex flex-col md:flex-row md:items-center justify-between gap-2">
                  <span>
                    <span className="font-semibold">{s.row.description ?? s.row.sku}</span>
                    <span className="font-mono text-[#98A2B3]"> {s.row.sku}</span>
                    <span className="block text-[11px] text-[#667085]">
                      {qty(s.row.available_qty, s.row.uom)} in SmartStock · sells {s.row.forecast_velocity_daily!.toFixed(1)}/day ·
                      {s.lastSale ? ` last sale ${formatAgo(s.lastSale)}` : ' no sale in 14 days'}
                      {s.lostPerDay != null ? ` · ${eur(s.lostPerDay)}/day at risk` : ''}
                    </span>
                  </span>
                  <Button size="sm" variant="secondary" disabled={sent.has(key) || Boolean(busy)} isLoading={busy === key}
                    onClick={() => sendTask(key, `Check shelf: ${s.row.description ?? s.row.sku} not selling (system shows ${num(s.row.available_qty)})`, s.row.sku, 'count')}>
                    {sent.has(key) ? 'Sent' : 'Ask floor to check'}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Card title="Shelf refill from the back room">
        {!data.plant && !loading ? (
          <p className="text-xs text-[#B54708]">This store has no SAP plant code, so its shelf and bin mapping cannot be read.</p>
        ) : data.refills.length === 0 ? (
          <p className="text-xs text-[#667085]">No shelf is below its minimum with stock in the back room. Shelf minimums and bins are set on the Back-store page.</p>
        ) : (
          <ul className="divide-y divide-[#F2F4F7] text-xs">
            {data.refills.map((r) => {
              const key = `refill-${r.sku}-${r.bin_code}`;
              const move = num(r.suggested_move_qty);
              return (
                <li key={key} className="py-2 flex items-center justify-between gap-2">
                  <span>
                    <span className="font-mono font-semibold">{r.sku}</span>
                    <span className="text-[#667085]"> · shelf {r.shelf_location ?? '—'} has {qty(num(r.shelf_qty))} (min {qty(num(r.min_shelf_qty))}) · bin {r.bin_code ?? '—'} has {qty(num(r.backstore_qty))}</span>
                  </span>
                  <Button size="sm" variant="secondary" disabled={sent.has(key) || Boolean(busy) || !(move && move > 0)} isLoading={busy === key}
                    onClick={() => sendTask(key, `Refill ${move} × ${r.sku} from bin ${r.bin_code ?? ''} to shelf ${r.shelf_location ?? ''}`, r.sku, 'bin_movement', r.shelf_location)}>
                    {sent.has(key) ? 'Sent' : `Refill ${move ?? ''}`}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
