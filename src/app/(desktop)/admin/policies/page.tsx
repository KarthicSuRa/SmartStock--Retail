'use client';

// /src/app/(desktop)/admin/policies/page.tsx
// Replenishment policies in force, live from reorder_config (per store × item
// settings written by planners) and automation_controls.

import React from 'react';
import Link from 'next/link';
import { PageHeader } from '@/components/domain/RoleGuard';
import { AutomationControls } from '@/components/domain/AutomationControls';
import { ErrorBanner, Loading, Stat } from '@/components/ui/Live';
import { supabase } from '@/lib/supabase';
import { fetchAllRows, num, useLive } from '@/lib/live';
import { useStoreContext } from '@/hooks/useStoreContext';

interface Cfg { store_id: string; service_level_pct: number | null; review_period_days: number | null; lead_time_days: number | null; auto_reorder: boolean | null; auto_release_critical: boolean | null; min_confidence_score: number | null; fixed_safety_stock: number | null; fixed_reorder_point: number | null; auto_reorder_max_qty: number | null }

const median = (v: number[]) => (v.length ? [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] : null);

export default function PoliciesPage() {
  const { tenantId } = useStoreContext();
  const data = useLive(async () => {
    const [cfg, stores] = await Promise.all([
      fetchAllRows<Cfg>((from, to) => supabase.from('reorder_config')
        .select('store_id, service_level_pct, review_period_days, lead_time_days, auto_reorder, auto_release_critical, min_confidence_score, fixed_safety_stock, fixed_reorder_point, auto_reorder_max_qty').range(from, to) as any, 100_000),
      supabase.from('stores').select('id, name').order('name'),
    ]);
    return { cfg, stores: (stores.data ?? []) as { id: string; name: string }[] };
  }, [], { cfg: [] as Cfg[], stores: [] as { id: string; name: string }[] }, Boolean(tenantId));

  const { cfg, stores } = data.data;
  const values = (k: keyof Cfg) => cfg.map((c) => num(c[k] as any)).filter((v): v is number => v != null);
  const perStore = stores.map((s) => {
    const mine = cfg.filter((c) => c.store_id === s.id);
    return {
      ...s,
      items: mine.length,
      auto: mine.filter((c) => c.auto_reorder).length,
      critical: mine.filter((c) => c.auto_release_critical).length,
      fixed: mine.filter((c) => c.fixed_reorder_point != null || c.fixed_safety_stock != null).length,
      service: median(mine.map((c) => num(c.service_level_pct)).filter((v): v is number => v != null)),
    };
  }).filter((s) => s.items > 0);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Replenishment Policies"
        subtitle="The ordering rules currently configured for your items, and the switches that pause automatic actions."
        actions={<Link href="/admin/policies/item-settings" className="inline-flex items-center px-3 h-8 rounded-lg border border-[#D0D5DD] text-xs font-semibold">Edit item settings</Link>}
      />
      <AutomationControls />
      <ErrorBanner error={data.error} onRetry={data.refresh} />
      {data.loading && cfg.length === 0 ? <Loading /> : (
        <>
          <div className="op-card bg-white p-5 space-y-3">
            <h2 className="text-sm font-bold text-[#101828]">Item settings in force</h2>
            {cfg.length === 0 ? (
              <p className="text-xs text-[#667085]">No item has its own settings yet, so every item uses the standard rules: 95% service level, 7-day review period, 7-day lead time, 20% lead-time variability, minimum stock confidence 70, no automatic ordering.</p>
            ) : (
              <div className="stat-strip grid grid-cols-2 lg:grid-cols-4">
                <Stat label="Items with own settings" value={cfg.length.toLocaleString()} />
                <Stat label="Auto-reorder on" value={cfg.filter((c) => c.auto_reorder).length.toLocaleString()} />
                <Stat label="Critical auto-release on" value={cfg.filter((c) => c.auto_release_critical).length.toLocaleString()} />
                <Stat label="Fixed reorder point / safety stock" value={cfg.filter((c) => c.fixed_reorder_point != null || c.fixed_safety_stock != null).length.toLocaleString()} />
                <Stat label="Median service level" value={median(values('service_level_pct')) != null ? `${median(values('service_level_pct'))}%` : '95% (standard)'} />
                <Stat label="Median review period" value={median(values('review_period_days')) != null ? `${median(values('review_period_days'))} days` : '7 days (standard)'} />
                <Stat label="Median lead time" value={median(values('lead_time_days')) != null ? `${median(values('lead_time_days'))} days` : '7 days (standard)'} />
                <Stat label="Median minimum confidence" value={median(values('min_confidence_score')) != null ? String(median(values('min_confidence_score'))) : '70 (standard)'} />
              </div>
            )}
          </div>
          {perStore.length > 0 && (
            <div className="op-card bg-white overflow-hidden">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-[#F9FAFB] text-[#667085] border-b border-[#EAECF0]">
                    <th className="py-2 px-3 text-start font-semibold">Store</th>
                    <th className="py-2 px-3 text-end font-semibold">Items configured</th>
                    <th className="py-2 px-3 text-end font-semibold">Auto-reorder</th>
                    <th className="py-2 px-3 text-end font-semibold">Critical auto-release</th>
                    <th className="py-2 px-3 text-end font-semibold">Fixed levels</th>
                    <th className="py-2 px-3 text-end font-semibold">Median service level</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EAECF0]">
                  {perStore.map((s) => (
                    <tr key={s.id}>
                      <td className="py-2 px-3 font-semibold text-[#101828]">{s.name}</td>
                      <td className="py-2 px-3 text-end font-mono">{s.items}</td>
                      <td className="py-2 px-3 text-end font-mono">{s.auto}</td>
                      <td className="py-2 px-3 text-end font-mono">{s.critical}</td>
                      <td className="py-2 px-3 text-end font-mono">{s.fixed}</td>
                      <td className="py-2 px-3 text-end font-mono">{s.service != null ? `${s.service}%` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="text-xs text-[#667085]">Forecast and confidence health: <Link href="/admin/decision-governance" className="text-[#14706B] font-semibold">Decision governance →</Link></p>
        </>
      )}
    </div>
  );
}
