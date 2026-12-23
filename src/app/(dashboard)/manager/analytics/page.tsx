'use client';

// /src/app/(dashboard)/manager/analytics/page.tsx
// Performance from live data: how alerts were acted on, vendor delivery,
// count accuracy and expiry exposure. Empty figures mean no data yet.

import React from 'react';
import { useStoreContext } from '@/hooks/useStoreContext';
import { Stat, ErrorBanner, Loading, NoStore, Card } from '@/components/ui/Live';
import { useLive, eur, pct } from '@/lib/live';
import {
  fetchReplenishmentPerformance, fetchVendorPerformance, fetchCountStats, fetchExpiryStats,
  ReplenishmentPerformance, VendorPerformance, CountStats, ExpiryStats,
} from '@/lib/analytics';

interface Data { repl: ReplenishmentPerformance | null; vendors: VendorPerformance[]; counts: CountStats | null; expiry: ExpiryStats | null }

export default function ManagerAnalyticsPage() {
  const { tenantId, activeStoreId, activeStoreName } = useStoreContext();
  const { data, loading, error, refresh } = useLive<Data>(async () => {
    const [repl, vendors, counts, expiry] = await Promise.all([
      fetchReplenishmentPerformance(30), fetchVendorPerformance(90), fetchCountStats(activeStoreId, 7), fetchExpiryStats(activeStoreId),
    ]);
    return { repl, vendors, counts, expiry };
  }, [activeStoreId], { repl: null, vendors: [], counts: null, expiry: null }, Boolean(tenantId));

  if (!tenantId) return <NoStore />;
  const { repl, vendors, counts, expiry } = data;

  return (
    <div className="space-y-3">
      <div>
        <h1 className="text-base font-semibold">Performance</h1>
        <p className="text-xs text-[#667085]">{activeStoreName} · replenishment across your stores</p>
      </div>
      <ErrorBanner error={error} onRetry={refresh} />
      {loading && !repl ? <Loading /> : (
        <>
          <Card title="Replenishment, last 30 days">
            <div className="stat-strip grid grid-cols-2">
              <Stat label="Alerts raised" value={repl?.alerts ?? 0} />
              <Stat label="Acted on" value={repl?.actionRatePct != null ? pct(repl.actionRatePct) : '—'} hint={`${repl?.actedOn ?? 0} staged, ${repl?.dismissed ?? 0} dismissed`} />
              <Stat label="Median time to act" value={repl?.medianHoursToAction != null ? `${repl.medianHoursToAction.toFixed(1)} h` : '—'} />
              <Stat label="Ordered in SAP" value={eur(repl?.valueOrdered ?? 0)} hint={`${repl?.requisitionsInSap ?? 0} requisitions${repl?.sapRejected ? `, ${repl.sapRejected} rejected` : ''}`} />
            </div>
          </Card>

          <Card title="Vendor delivery, last 90 days">
            {vendors.length === 0 ? (
              <p className="text-xs text-[#667085]">No deliveries matched to purchase orders yet. They are measured when goods receipts are synced from SAP.</p>
            ) : (
              <ul className="divide-y divide-[#F2F4F7] text-xs">
                {vendors.map((v) => (
                  <li key={v.vendor_id} className="py-2 flex justify-between gap-2">
                    <span>{v.vendor_name} <span className="text-[#667085] font-mono">{v.vendor_code}</span></span>
                    <span className="font-mono">
                      <span className={v.onTimePct != null && v.onTimePct < 90 ? 'text-[#B42318]' : ''}>{v.onTimePct != null ? pct(v.onTimePct) : '—'} on time</span>
                      <span className="text-[#667085]"> · {v.avgDriftDays != null ? `${v.avgDriftDays > 0 ? '+' : ''}${v.avgDriftDays.toFixed(1)} d` : '—'} · {v.deliveries}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="Counts this week">
            <div className="stat-strip grid grid-cols-2">
              <Stat label="Counts" value={counts?.counts ?? 0} hint={`${counts?.itemsCounted ?? 0} items`} />
              <Stat label="With a difference" value={counts?.variancePct != null ? pct(counts.variancePct) : '—'} tone={(counts?.variancePct ?? 0) > 10 ? 'warning' : 'neutral'} />
              <Stat label="Ghost stock found" value={counts?.ghostStock ?? 0} hint="System showed stock, shelf was empty" tone={counts?.ghostStock ? 'critical' : 'good'} />
              <Stat label="Difference value" value={eur(counts?.varianceValue ?? 0)} hint="At standard price" />
            </div>
          </Card>

          <Card title="Expiry">
            <div className="stat-strip grid grid-cols-2">
              <Stat label="Batches expiring in 7 days" value={expiry?.batchesExpiringWeek ?? 0} hint={eur(expiry?.valueExpiringWeek ?? 0)} tone={expiry?.batchesExpiringWeek ? 'warning' : 'good'} />
              <Stat label="Expired still on hand" value={expiry?.expiredOnHand ?? 0} hint={eur(expiry?.expiredValue ?? 0)} tone={expiry?.expiredOnHand ? 'critical' : 'good'} />
            </div>
            {expiry?.unpriced ? <p className="text-2xs text-[#667085] mt-2">{expiry.unpriced} batch{expiry.unpriced === 1 ? '' : 'es'} without a price are not in the value.</p> : null}
          </Card>
        </>
      )}
    </div>
  );
}
