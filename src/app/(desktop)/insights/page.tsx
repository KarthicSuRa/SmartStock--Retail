'use client';

// /src/app/(desktop)/insights/page.tsx
// Insights across every store the user can see, computed from live tables:
// store comparison, replenishment and vendor performance, forecast quality and
// the mix of stock problems. The findings at the top are fixed rules applied
// to these figures; each one says which figure triggered it.

import { supabase } from '@/lib/supabase';
import { fetchShelfReports } from '@/lib/store-day-data';
import React, { useMemo } from 'react';
import Link from 'next/link';
import { useStoreContext } from '@/hooks/useStoreContext';
import { Button } from '@/components/ui/Button';
import { PageHeader, ErrorBanner, Stat, Card, NoStore, Loading } from '@/components/ui/Live';
import { useLive, eur, pct, humanize, downloadCsv, CASE_TYPE_LABEL } from '@/lib/live';
import {
  fetchStoreHealth, fetchReplenishmentPerformance, fetchVendorPerformance, fetchForecastQuality,
  fetchSapMatchByStore, fetchCaseMix, fetchWasteAndGaps, StoreHealthRow, ReplenishmentPerformance, VendorPerformance,
  ForecastQuality, CaseMixRow,
} from '@/lib/analytics';
import { RefreshCw, Download, AlertTriangle, CheckCircle2 } from 'lucide-react';

interface Data {
  stores: StoreHealthRow[];
  sap: Map<string, { checks: number; matchPct: number }>;
  repl: ReplenishmentPerformance | null;
  vendors: VendorPerformance[];
  forecast: ForecastQuality | null;
  cases: CaseMixRow[];
  waste: Awaited<ReturnType<typeof fetchWasteAndGaps>>['stores'];
  shelves: { name: string; reports: number; units: number; value: number }[];
}
const EMPTY: Data = { stores: [], sap: new Map(), repl: null, vendors: [], forecast: null, cases: [], waste: new Map(), shelves: [] };

interface Finding { tone: 'critical' | 'warning' | 'good'; text: string; href?: string; link?: string }

function findings(d: Data): Finding[] {
  const out: Finding[] = [];
  const worst = d.stores.filter((s) => s.critical > 0).sort((a, b) => b.critical - a.critical)[0];
  if (worst) out.push({ tone: 'critical', text: `${worst.store_name} has ${worst.critical} item${worst.critical === 1 ? '' : 's'} at or below safety stock.`, href: '/dashboard', link: 'Replenishment' });
  for (const s of d.stores) {
    const m = d.sap.get(s.store_id);
    if (m && m.checks >= 20 && m.matchPct < 95) out.push({ tone: 'warning', text: `${s.store_name}: only ${pct(m.matchPct)} of ${m.checks} SAP comparisons matched in 7 days.`, href: '/admin/reconciliation', link: 'Reconciliation' });
  }
  if (d.repl && d.repl.alerts >= 10 && d.repl.actionRatePct != null && d.repl.actionRatePct < 60) {
    out.push({ tone: 'warning', text: `Only ${pct(d.repl.actionRatePct)} of ${d.repl.alerts} reorder alerts in 30 days became a requisition or transfer.`, href: '/dashboard', link: 'Open alerts' });
  }
  if (d.repl?.medianHoursToAction != null && d.repl.medianHoursToAction > 24) {
    out.push({ tone: 'warning', text: `Alerts wait a median ${d.repl.medianHoursToAction.toFixed(0)} hours before a requisition is raised.` });
  }
  if (d.repl?.sapRejected) out.push({ tone: 'critical', text: `${d.repl.sapRejected} requisition${d.repl.sapRejected === 1 ? ' was' : 's were'} rejected by SAP in 30 days.`, href: '/procurement', link: 'Procurement' });
  for (const v of d.vendors) {
    if (v.deliveries >= 5 && v.onTimePct != null && v.onTimePct < 85) {
      out.push({ tone: 'warning', text: `${v.vendor_name} delivered ${pct(v.onTimePct)} on time (${v.deliveries} deliveries, ${v.avgDriftDays != null ? `${v.avgDriftDays.toFixed(1)} days late on average` : 'lateness unknown'}). Lead times used for reorder points may be too short.` });
    }
  }
  if (d.forecast && d.forecast.measured >= 20) {
    if (d.forecast.meanBiasPct != null && Math.abs(d.forecast.meanBiasPct) > 10) {
      out.push({ tone: 'warning', text: `Forecasts run ${d.forecast.meanBiasPct > 0 ? 'high' : 'low'} by ${pct(Math.abs(d.forecast.meanBiasPct))} on average${d.forecast.meanBiasPct > 0 ? ' (overstock risk)' : ' (stockout risk)'}.` });
    }
    if (d.forecast.drifted / d.forecast.measured > 0.2) {
      out.push({ tone: 'warning', text: `${d.forecast.drifted} of ${d.forecast.measured} measured forecasts missed accuracy targets; those items fall back to sales-rate planning.` });
    }
  }
  const shrink = d.cases.find((c) => c.case_type === 'SHRINK_SUSPECTED');
  if (shrink && shrink.open > 0) out.push({ tone: 'critical', text: `${shrink.open} open suspected-shrink case${shrink.open === 1 ? '' : 's'}${shrink.exposure ? ` worth ${eur(shrink.exposure)}` : ''}.`, href: '/actions', link: 'Actions' });
  if (!out.length && d.stores.length) out.push({ tone: 'good', text: 'No rule triggered: stock, SAP matching, replenishment and vendors are within their limits.' });
  return out;
}

export default function InsightsPage() {
  const { tenantId } = useStoreContext();
  const { data, loading, error, refresh } = useLive<Data>(async () => {
    const [stores, sap, repl, vendors, forecast, cases, waste, shelves, plants] = await Promise.all([
      fetchStoreHealth(), fetchSapMatchByStore(7), fetchReplenishmentPerformance(30), fetchVendorPerformance(90),
      fetchForecastQuality(30), fetchCaseMix(30), fetchWasteAndGaps(30), fetchShelfReports(30),
      supabase.from('stores').select('id, name, sap_plant_code').order('name'),
    ]);
    return { stores, sap, repl, vendors, forecast, cases, waste: waste.stores,
      shelves: ((plants.data ?? []) as { name: string; sap_plant_code: string }[]).flatMap((p) => {
        const r = shelves.get(p.sap_plant_code);
        return r ? [{ name: p.name, ...r }] : [];
      }),
    };
  }, [], EMPTY, Boolean(tenantId));

  const found = useMemo(() => findings(data), [data]);
  if (!tenantId) return <NoStore />;

  const totals = data.stores.reduce((t, s) => ({ items: t.items + s.items, critical: t.critical + s.critical, atRisk: t.atRisk + s.atRisk, value: t.value + s.stockValue }), { items: 0, critical: 0, atRisk: 0, value: 0 });
  const { repl, forecast } = data;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Insights"
        subtitle={`All ${data.stores.length} store${data.stores.length === 1 ? '' : 's'} you can see · live figures`}
        actions={
          <>
            <Button variant="ghost" size="sm" onClick={refresh} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>Refresh</Button>
            <Button variant="secondary" size="sm" disabled={!data.stores.length} leftIcon={<Download className="w-3.5 h-3.5" />}
              onClick={() => downloadCsv('store-comparison.csv', data.stores.map((s) => ({
                store: s.store_name, items: s.items, critical: s.critical, at_risk: s.atRisk, low_confidence: s.lowConfidence,
                sap_differences: s.sapDifferences, sap_match_pct_7d: data.sap.get(s.store_id)?.matchPct ?? null, stock_value: s.stockValue,
                open_actions: s.openCases, awaiting_approval_value: s.awaitingApprovalValue,
              })))}>
              Export stores
            </Button>
          </>
        }
      />
      <ErrorBanner error={error} onRetry={refresh} />

      {loading && !data.stores.length ? <Loading /> : (
        <>
          <Card title="Findings">
            <ul className="space-y-2">
              {found.map((f, i) => (
                <li key={i} className="flex items-start gap-2 text-xs">
                  {f.tone === 'good'
                    ? <CheckCircle2 className="w-4 h-4 text-[#067647] shrink-0" />
                    : <AlertTriangle className={`w-4 h-4 shrink-0 ${f.tone === 'critical' ? 'text-[#D92D20]' : 'text-[#B54708]'}`} />}
                  <span className="flex-1">{f.text}</span>
                  {f.href && <Link href={f.href} className="font-semibold text-[#14706B] shrink-0">{f.link}</Link>}
                </li>
              ))}
            </ul>
          </Card>

          <div className="stat-strip grid grid-cols-2 lg:grid-cols-4">
            <Stat label="Items tracked" value={totals.items} hint={`${totals.atRisk} need attention`} />
            <Stat label="Critical items" value={totals.critical} tone={totals.critical ? 'critical' : 'good'} />
            <Stat label="Alerts acted on (30 d)" value={repl?.actionRatePct != null ? pct(repl.actionRatePct) : '—'} hint={repl ? `${repl.alerts} raised` : undefined} />
            <Stat label="Forecast error (WAPE)" value={forecast?.medianWapePct != null ? pct(forecast.medianWapePct) : '—'} hint={forecast?.measured ? `${forecast.measured} measured, median` : 'No matured forecasts yet'} />
          </div>

          <Card title="Store comparison">
            {data.stores.length === 0 ? <p className="text-xs text-[#667085]">No stock positions yet.</p> : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-2xs text-[#667085] border-b border-[#EAECF0]">
                      <th className="py-2 pr-3">Store</th>
                      <th className="py-2 pr-3 text-right">Items</th>
                      <th className="py-2 pr-3 text-right">Critical</th>
                      <th className="py-2 pr-3 text-right">At risk</th>
                      <th className="py-2 pr-3 text-right">Low confidence</th>
                      <th className="py-2 pr-3 text-right">SAP match (7 d)</th>
                      <th className="py-2 pr-3 text-right">Stock value</th>
                      <th className="py-2 pr-3 text-right">Open actions</th>
                      <th className="py-2 text-right">To approve</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F2F4F7]">
                    {data.stores.map((s) => {
                      const m = data.sap.get(s.store_id);
                      return (
                        <tr key={s.store_id}>
                          <td className="py-2 pr-3 font-semibold">{s.store_name}</td>
                          <td className="py-2 pr-3 text-right font-mono">{s.items}</td>
                          <td className={`py-2 pr-3 text-right font-mono ${s.critical ? 'text-[#B42318] font-semibold' : ''}`}>{s.critical}</td>
                          <td className="py-2 pr-3 text-right font-mono">{s.atRisk}</td>
                          <td className="py-2 pr-3 text-right font-mono">{s.lowConfidence}</td>
                          <td className={`py-2 pr-3 text-right font-mono ${m && m.matchPct < 95 ? 'text-[#B54708]' : ''}`}>{m ? `${pct(m.matchPct)} of ${m.checks}` : '—'}</td>
                          <td className="py-2 pr-3 text-right font-mono">{eur(s.stockValue)}{s.unpriced ? <span className="text-[#667085]"> +{s.unpriced}?</span> : null}</td>
                          <td className="py-2 pr-3 text-right font-mono">{s.openCases}</td>
                          <td className="py-2 text-right font-mono">{s.awaitingApproval ? `${s.awaitingApproval} · ${eur(s.awaitingApprovalValue)}` : '—'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {data.stores.some((s) => s.unpriced) && <p className="text-2xs text-[#667085] pt-2">“+n?” = items without a SAP standard price, not in the value.</p>}
              </div>
            )}
          </Card>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Card title="Stock problems raised (30 days)">
              {data.cases.length === 0 ? <p className="text-xs text-[#667085]">No cases raised.</p> : (
                <ul className="divide-y divide-[#F2F4F7] text-xs">
                  {data.cases.map((c) => (
                    <li key={c.case_type} className="py-2 flex justify-between gap-2">
                      <span>{CASE_TYPE_LABEL[c.case_type] ?? humanize(c.case_type)}</span>
                      <span className="font-mono text-[#475467]">{c.raised} raised · {c.resolved} closed · {c.open} open{c.exposure ? ` · ${eur(c.exposure)}` : ''}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            <Card title="Vendor delivery (90 days)">
              {data.vendors.length === 0 ? (
                <p className="text-xs text-[#667085]">No deliveries matched to purchase orders yet. They are measured when goods receipts sync from SAP.</p>
              ) : (
                <ul className="divide-y divide-[#F2F4F7] text-xs">
                  {data.vendors.slice(0, 15).map((v) => (
                    <li key={v.vendor_id} className="py-2 flex justify-between gap-2">
                      <span>{v.vendor_name} <span className="font-mono text-[#667085]">{v.vendor_code}</span></span>
                      <span className="font-mono">
                        <span className={v.onTimePct != null && v.onTimePct < 85 ? 'text-[#B42318]' : ''}>{v.onTimePct != null ? pct(v.onTimePct) : '—'}</span>
                        <span className="text-[#667085]"> · {v.avgDriftDays != null ? `${v.avgDriftDays > 0 ? '+' : ''}${v.avgDriftDays.toFixed(1)} d` : '—'} · {v.deliveries}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>

          <Card title="Waste and empty shelves">
            {data.waste.size === 0 ? <p className="text-xs text-[#667085]">No stock positions yet.</p> : (
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-2xs text-[#667085] border-b border-[#EAECF0]">
                    <th className="py-2 pr-3">Store</th>
                    <th className="py-2 pr-3 text-right">Written off (30 days)</th>
                    <th className="py-2 pr-3 text-right">Value</th>
                    <th className="py-2 text-right">Out of stock now</th>
                  </tr>
                </thead>
                <tbody>
                  {data.stores.filter((s) => data.waste.has(s.store_id)).map((s) => {
                    const w = data.waste.get(s.store_id)!;
                    return (
                      <tr key={s.store_id} className="border-b border-[#F2F4F7]">
                        <td className="py-2 pr-3">{s.store_name}</td>
                        <td className="py-2 pr-3 text-right font-mono">{Math.round(w.units * 100) / 100}</td>
                        <td className="py-2 pr-3 text-right font-mono">{eur(w.value)}{w.unpriced ? ' +?' : ''}</td>
                        <td className="py-2 text-right font-mono">{w.empty} of {w.items}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Card>

          <Card title="Empty shelves reported (30 days)">
            {data.shelves.length === 0 ? <p className="text-xs text-[#667085]">No empty shelf has been reported.</p> : (
              <>
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-2xs text-[#667085] border-b border-[#EAECF0]">
                      <th className="py-2 pr-3">Store</th>
                      <th className="py-2 pr-3 text-right">Reports</th>
                      <th className="py-2 pr-3 text-right">Missed sales (units)</th>
                      <th className="py-2 text-right">At standard price</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.shelves.map((r) => (
                      <tr key={r.name} className="border-b border-[#F2F4F7]">
                        <td className="py-2 pr-3">{r.name}</td>
                        <td className="py-2 pr-3 text-right font-mono">{r.reports}</td>
                        <td className="py-2 pr-3 text-right font-mono">{Math.round(r.units)}</td>
                        <td className="py-2 text-right font-mono">{eur(r.value)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="text-2xs text-[#667085] pt-2">A rough estimate: the item’s daily sales for as long as the refill task stayed open, at most two days.</p>
              </>
            )}
          </Card>

          <Card title="Forecast quality (30 days)">
            {!forecast?.measured ? (
              <p className="text-xs text-[#667085]">No forecast has matured yet. forecast-evaluation compares each forecast with actual sales once its period has passed.</p>
            ) : (
              <div className="stat-strip grid grid-cols-2 lg:grid-cols-4">
                <Stat label="Measured" value={forecast.measured} />
                <Stat label="Median error (WAPE)" value={pct(forecast.medianWapePct)} />
                <Stat label="Average bias" value={forecast.meanBiasPct != null ? `${forecast.meanBiasPct > 0 ? '+' : ''}${pct(forecast.meanBiasPct)}` : '—'} hint="+ forecast too high" />
                <Stat label="Not trusted" value={forecast.drifted} hint="Fall back to sales-rate planning" tone={forecast.drifted ? 'warning' : 'good'} />
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
