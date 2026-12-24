'use client';

// /src/app/(desktop)/home/page.tsx
// Operations home for the active store: what needs attention now, from live
// cases, stock positions, reconciliation results and integration health.

import { MorningList } from '@/components/domain/MorningList';
import React from 'react';
import Link from 'next/link';
import { useStoreContext } from '@/hooks/useStoreContext';
import { supabase } from '@/lib/supabase';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { PageHeader, ErrorBanner, Loading, Stat, Card, NoStore } from '@/components/ui/Live';
import {
  useLive, fetchPlanning, fetchOpenCases, sortCases, exposureSummary, eur, qty, pct, humanize,
  CASE_TYPE_LABEL, STOCK_STATUS_LABEL, STOCK_STATUS_BADGE, PlanningRow, CaseRow, must,
} from '@/lib/live';
import { formatDueIn, formatAgo } from '@/lib/operations';
import { ArrowRight, RefreshCw } from 'lucide-react';

interface HomeData {
  planning: PlanningRow[];
  cases: CaseRow[];
  recon: { status: string; created_at: string }[];
  feeds: { name: string; last_event_at: string | null; status: string | null }[];
}

// POS connections for the store and their latest health record. Only
// non-secret columns are selected.
async function loadFeeds(storeId: string): Promise<HomeData['feeds']> {
  const configs = must(await supabase.from('pos_configurations')
    .select('id, pos_name, pos_type, is_active, last_seen_at').eq('store_id', storeId)) as any[];
  if (!configs.length) return [];
  const health = must(await supabase.from('pos_feed_health')
    .select('pos_config_id, health_status, last_event_at').in('pos_config_id', configs.map((c) => c.id))) as any[];
  return configs.map((c) => {
    const h = health.find((x) => x.pos_config_id === c.id);
    return {
      name: `${c.pos_name ?? c.pos_type ?? 'POS'}${c.is_active ? '' : ' (inactive)'}`,
      last_event_at: h?.last_event_at ?? c.last_seen_at ?? null,
      status: h?.health_status ?? null,
    };
  });
}

const EMPTY: HomeData = { planning: [], cases: [], recon: [], feeds: [] };

export default function HomePage() {
  const { tenantId, activeStoreId, activeStoreName, userName } = useStoreContext();

  const { data, loading, error, refresh } = useLive<HomeData>(async () => {
    const since = new Date(Date.now() - 7 * 86400_000).toISOString();
    const [planning, cases, recon, feeds] = await Promise.all([
      fetchPlanning(activeStoreId),
      fetchOpenCases(activeStoreId),
      supabase.from('inventory_reconciliations').select('status, created_at')
        .eq('location_id', activeStoreId!).gte('created_at', since).order('created_at', { ascending: false }).limit(1000)
        .then(must),
      loadFeeds(activeStoreId!),
    ]);
    return { planning, cases, recon: recon as HomeData['recon'], feeds: feeds as HomeData['feeds'] };
  }, [activeStoreId], EMPTY, Boolean(tenantId && activeStoreId));

  if (!tenantId) return <NoStore />;

  const cases = sortCases(data.cases);
  const exposure = exposureSummary(cases);
  const critical = cases.filter((c) => c.severity === 'CRITICAL').length;
  const byStatus = data.planning.reduce<Record<string, number>>((acc, r) => {
    acc[r.stock_status] = (acc[r.stock_status] ?? 0) + 1;
    return acc;
  }, {});
  const atRisk = data.planning
    .filter((r) => r.stock_status !== 'HEALTHY')
    .sort((a, b) => (a.runout_days ?? Infinity) - (b.runout_days ?? Infinity))
    .slice(0, 8);
  const lowConfidence = data.planning.filter((r) => r.confidence_score != null && r.confidence_score < 70).length;

  // Latest comparison per run: share of items that matched or were explained.
  const latestRun = data.recon[0]?.created_at?.slice(0, 16);
  const run = latestRun ? data.recon.filter((r) => r.created_at.slice(0, 16) === latestRun) : [];
  const accuracy = run.length ? (run.filter((r) => r.status !== 'UNEXPLAINED_VARIANCE').length / run.length) * 100 : null;

  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const firstName = userName ? userName.split(/[ @]/)[0] : null;

  return (
    <div className="space-y-6">
      <MorningList />

      <PageHeader
        title={`${greeting}${firstName ? `, ${firstName}` : ''}`}
        subtitle={
          <>
            {activeStoreName ?? 'No store selected'} · <strong className="text-[#101828]">{cases.length} open action{cases.length === 1 ? '' : 's'}</strong>
            {exposure.known > 0 && <> · <strong className="text-[#D92D20] font-mono">{eur(exposure.known)}</strong> estimated exposure</>}
            {exposure.unknown > 0 && <> ({exposure.unknown} without a price)</>}
          </>
        }
        actions={
          <>
            <Button variant="ghost" size="sm" onClick={refresh} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>Refresh</Button>
            <Link href="/actions"><Button variant="primary" size="sm" rightIcon={<ArrowRight className="w-4 h-4" />}>Open Actions inbox</Button></Link>
          </>
        }
      />

      <ErrorBanner error={error} onRetry={refresh} />
      {!activeStoreId && <NoStore />}

      {loading ? <Loading /> : (
        <>
          <div className="stat-strip grid grid-cols-2 lg:grid-cols-4">
            <Stat label="Critical actions" value={critical} tone={critical ? 'critical' : 'good'} hint={`${cases.length} open in total`} />
            <Stat label="Items at risk" value={(byStatus.CRITICAL_RISK ?? 0) + (byStatus.STOCKOUT_IMMINENT ?? 0)} tone={(byStatus.CRITICAL_RISK ?? 0) ? 'critical' : 'neutral'} hint={`${byStatus.REPLENISHMENT_NEEDED ?? 0} below reorder point · ${data.planning.length} items tracked`} />
            <Stat label="Low-confidence items" value={lowConfidence} tone={lowConfidence ? 'warning' : 'good'} hint="Confidence score below 70" />
            <Stat label="SAP match rate" value={pct(accuracy)} tone={accuracy == null ? 'neutral' : accuracy >= 95 ? 'good' : 'warning'} hint={latestRun ? `Last comparison ${formatAgo(data.recon[0].created_at)}` : 'No comparison in the last 7 days'} />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Card title="Most urgent actions" actions={<Link href="/actions" className="text-xs font-semibold text-[#14706B]">All actions</Link>}>
              {cases.length === 0 ? (
                <p className="text-xs text-[#667085]">No open actions for this store.</p>
              ) : (
                <ul className="divide-y divide-[#EAECF0]">
                  {cases.slice(0, 6).map((c) => {
                    const due = formatDueIn(c.due_at);
                    return (
                      <li key={c.id} className="py-2.5 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <Badge status={c.severity === 'CRITICAL' ? 'critical' : c.severity === 'HIGH' ? 'warning' : 'neutral'} size="sm">{c.severity}</Badge>
                            <span className="text-xs font-semibold text-[#101828]">{CASE_TYPE_LABEL[c.case_type] ?? humanize(c.case_type)}</span>
                            {c.sku && <span className="font-mono text-2xs text-[#667085]">{c.sku}</span>}
                          </div>
                          <p className="text-2xs text-[#667085] truncate">{c.recommended_action?.reason ?? humanize(c.recommended_action?.action) ?? ''}</p>
                        </div>
                        <div className="text-right shrink-0">
                          <p className="text-xs font-mono text-[#101828]">{eur(c.financial_exposure)}</p>
                          <p className={`text-2xs first-letter:uppercase ${due?.startsWith('overdue') ? 'text-[#D92D20]' : 'text-[#667085]'}`}>{due ?? 'no due date'}</p>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Card>

            <Card title="Items closest to running out" actions={<Link href="/inventory" className="text-xs font-semibold text-[#14706B]">All inventory</Link>}>
              {atRisk.length === 0 ? (
                <p className="text-xs text-[#667085]">{data.planning.length ? 'Every tracked item is above its reorder level.' : 'No stock positions yet. They appear after the first SAP sync or POS sale.'}</p>
              ) : (
                <ul className="divide-y divide-[#EAECF0]">
                  {atRisk.map((r) => (
                    <li key={r.material_id} className="py-2.5 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-[#101828] truncate">{r.description ?? r.sku}</p>
                        <p className="text-2xs text-[#667085] font-mono">{r.sku}</p>
                      </div>
                      <div className="text-right shrink-0 space-y-0.5">
                        <Badge status={STOCK_STATUS_BADGE[r.stock_status] ?? 'neutral'} size="sm">{STOCK_STATUS_LABEL[r.stock_status] ?? r.stock_status}</Badge>
                        <p className="text-2xs text-[#667085]">
                          {qty(r.available_qty, r.uom)} · {r.runout_days != null ? `${r.runout_days.toFixed(1)} days left` : 'no sales rate'}
                        </p>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>

          <Card title="POS feeds">
            {data.feeds.length === 0 ? (
              <p className="text-xs text-[#667085]">No POS feed reported for this store yet.</p>
            ) : (
              <ul className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {data.feeds.map((f, i) => (
                  <li key={i} className="text-xs border border-[#EAECF0] rounded-[6px] p-3">
                    <p className="font-semibold text-[#101828]">{f.name}</p>
                    <p className="text-[#667085]">Status: {humanize(f.status ?? 'unknown')}</p>
                    <p className="text-[#667085]">Last event: {f.last_event_at ? formatAgo(f.last_event_at) : 'never'}</p>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
