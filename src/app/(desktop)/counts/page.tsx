'use client';

// /src/app/(desktop)/counts/page.tsx
// Cycle counts for the active store.
//   * Today's list comes from daily-count-list (value, variance history and
//     time since last count decide the priority).
//   * Counts are blind: the expected quantity is not shown while counting.
//     The database takes SmartStock's own figure at insert, and a difference
//     opens an approval in the Actions inbox; stock changes only when a
//     manager approves it.

import React, { useState } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useToast } from '@/hooks/useToast';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { PageHeader, ErrorBanner, Stat, Card, NoStore, Loading } from '@/components/ui/Live';
import { useLive, must, num, qty, eur, pct, humanize, downloadCsv } from '@/lib/live';
import { invokeFunction, formatAgo } from '@/lib/operations';
import { fetchCountStats, CountStats } from '@/lib/analytics';
import { RefreshCw, Download } from 'lucide-react';

interface CountItem { material_id: string; sku: string; description: string | null; priority_score: number; reason: string; abc_class: string | null; days_since_last_count: number | null }
interface RecentCount { id: string; counted_at: string; physical_qty: number | null; system_qty: number | null; variance: number | null; count_method: string | null; material_id: string; material_master: { sku: string; description: string | null; standard_price: number | null } | null }

export default function CountsPage() {
  const { tenantId, activeStoreId, activeStoreName, userId } = useStoreContext();
  const { toast } = useToast();
  const enabled = Boolean(tenantId && activeStoreId);
  const [entry, setEntry] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);

  const list = useLive(async () => {
    const { data, error } = await invokeFunction<{ items: CountItem[]; total_recommended: number }>('daily-count-list', { store_id: activeStoreId, limit: 50 });
    if (error) throw new Error(error);
    return data ?? { items: [], total_recommended: 0 };
  }, [activeStoreId], { items: [] as CountItem[], total_recommended: 0 }, enabled);

  const recent = useLive(async () => {
    const since = new Date(Date.now() - 7 * 86400_000).toISOString();
    const [rows, stats] = await Promise.all([
      supabase.from('physical_counts')
        .select('id, counted_at, physical_qty, system_qty, variance, count_method, material_id, material_master(sku, description, standard_price)')
        .eq('store_id', activeStoreId!).gte('counted_at', since).order('counted_at', { ascending: false }).limit(200),
      fetchCountStats(activeStoreId, 7),
    ]);
    return { rows: (must(rows) as unknown as RecentCount[]), stats };
  }, [activeStoreId], { rows: [] as RecentCount[], stats: null as CountStats | null }, enabled);

  if (!tenantId) return <NoStore />;

  const record = async (item: CountItem) => {
    const raw = entry[item.material_id];
    const counted = Number(raw);
    if (raw == null || raw === '' || !Number.isFinite(counted) || counted < 0) {
      toast({ type: 'warning', title: 'Enter the quantity you counted' });
      return;
    }
    setSaving(item.material_id);
    const { data, error } = await supabase.from('physical_counts').insert({
      tenant_id: tenantId,
      store_id: activeStoreId,
      material_id: item.material_id,
      counted_by: userId,
      physical_qty: counted,
      system_qty: 0, // replaced by SmartStock's own figure in the database
      count_method: 'manual',
    }).select('system_qty, variance').single();
    setSaving(null);
    if (error) {
      toast({ type: 'error', title: 'Count not saved', description: error.message });
      return;
    }
    const diff = num(data?.variance) ?? 0;
    toast(diff === 0
      ? { type: 'success', title: `${item.sku}: count matches`, description: 'Nothing to approve.' }
      : { type: 'warning', title: `${item.sku}: difference of ${diff > 0 ? '+' : ''}${diff}`, description: `SmartStock expected ${num(data?.system_qty)}. Sent to the Actions inbox for approval.` });
    setEntry((e) => { const n = { ...e }; delete n[item.material_id]; return n; });
    list.refresh();
    recent.refresh();
  };

  const s = recent.data.stats;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Cycle counts"
        subtitle={`${activeStoreName ?? ''} · blind counts; differences go to a manager for approval`}
        actions={
          <>
            <Button variant="ghost" size="sm" onClick={() => { list.refresh(); recent.refresh(); }} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>Refresh</Button>
            <Button variant="secondary" size="sm" disabled={!recent.data.rows.length} leftIcon={<Download className="w-3.5 h-3.5" />}
              onClick={() => downloadCsv(`counts-${activeStoreName ?? 'store'}.csv`, recent.data.rows.map((r) => ({
                counted_at: r.counted_at, sku: r.material_master?.sku, description: r.material_master?.description,
                counted: r.physical_qty, expected: r.system_qty, difference: r.variance, method: r.count_method,
              })))}>
              Export 7 days
            </Button>
          </>
        }
      />
      <ErrorBanner error={list.error ?? recent.error} onRetry={() => { list.refresh(); recent.refresh(); }} />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Stat label="To count" value={list.data.total_recommended} hint="Due today or this week" />
        <Stat label="Counted (7 days)" value={s?.counts ?? 0} hint={`${s?.itemsCounted ?? 0} items`} />
        <Stat label="With a difference" value={s?.variancePct != null ? pct(s.variancePct) : '—'} tone={(s?.variancePct ?? 0) > 10 ? 'warning' : 'neutral'} />
        <Stat label="Difference value" value={eur(s?.varianceValue ?? 0)} hint={s?.ghostStock ? `${s.ghostStock} ghost stock` : 'At standard price'} tone={s?.ghostStock ? 'critical' : 'neutral'} />
      </div>

      <Card title="Count list">
        {list.loading && !list.data.items.length ? <Loading /> : list.data.items.length === 0 ? (
          <p className="text-xs text-[#667085] py-4 text-center">Nothing due. Items appear here by value, past differences and time since their last count.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[11px] uppercase text-[#667085] border-b border-[#EAECF0]">
                  <th className="py-2 pr-3">Item</th>
                  <th className="py-2 pr-3">Class</th>
                  <th className="py-2 pr-3">Why</th>
                  <th className="py-2 pr-3 text-right">Counted</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F2F4F7]">
                {list.data.items.map((it) => (
                  <tr key={it.material_id}>
                    <td className="py-2 pr-3">
                      <p className="font-semibold text-[#101828]">{it.description ?? it.sku}</p>
                      <p className="font-mono text-[11px] text-[#667085]">{it.sku}</p>
                    </td>
                    <td className="py-2 pr-3">{it.abc_class ? <Badge status={it.abc_class === 'A' ? 'warning' : 'neutral'} size="sm">{it.abc_class}</Badge> : '—'}</td>
                    <td className="py-2 pr-3 text-[#475467]">{it.reason}</td>
                    <td className="py-2 pr-3 text-right">
                      <input
                        type="number" min={0} inputMode="decimal" aria-label={`Counted quantity for ${it.sku}`}
                        value={entry[it.material_id] ?? ''}
                        onChange={(e) => setEntry((m) => ({ ...m, [it.material_id]: e.target.value }))}
                        onKeyDown={(e) => { if (e.key === 'Enter') record(it); }}
                        className="w-24 text-right font-mono border border-[#D0D5DD] rounded-[6px] px-1.5 py-1"
                      />
                    </td>
                    <td className="py-2 text-right">
                      <Button size="sm" disabled={Boolean(saving)} isLoading={saving === it.material_id} onClick={() => record(it)}>Record</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Counted in the last 7 days" actions={<Link href="/actions" className="text-xs font-semibold text-[#14706B]">Approve differences in Actions</Link>}>
        {recent.loading && !recent.data.rows.length ? <Loading /> : recent.data.rows.length === 0 ? (
          <p className="text-xs text-[#667085]">No counts in the last 7 days.</p>
        ) : (
          <ul className="divide-y divide-[#F2F4F7] text-xs">
            {recent.data.rows.map((r) => {
              const v = num(r.variance) ?? 0;
              const price = num(r.material_master?.standard_price);
              return (
                <li key={r.id} className="py-2 flex items-center justify-between gap-2">
                  <span>
                    <span className="font-semibold">{r.material_master?.description ?? r.material_master?.sku}</span>
                    <span className="text-[#667085]"> · counted {qty(num(r.physical_qty))}, expected {qty(num(r.system_qty))} · {humanize(r.count_method)} · {formatAgo(r.counted_at)}</span>
                  </span>
                  <span className={`font-mono ${v === 0 ? 'text-[#067647]' : 'text-[#B42318] font-semibold'}`}>
                    {v === 0 ? 'match' : `${v > 0 ? '+' : ''}${v}${price != null ? ` · ${eur(Math.abs(v) * price)}` : ''}`}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
