'use client';

// /src/app/(dashboard)/manager/page.tsx
// Manager overview on the phone: live figures for the active store and the
// health of every store the manager can see.

import { MorningList } from '@/components/domain/MorningList';
import React from 'react';
import Link from 'next/link';
import { useStoreContext } from '@/hooks/useStoreContext';
import { Stat, ErrorBanner, Loading, NoStore } from '@/components/ui/Live';
import { useLive, eur } from '@/lib/live';
import { fetchStoreHealth, StoreHealthRow } from '@/lib/analytics';
import { fetchAlerts } from '@/lib/procurement';
import { Bell, Package, BarChart3, ChevronRight } from 'lucide-react';

export default function ManagerHomePage() {
  const { tenantId, activeStoreId, activeStoreName } = useStoreContext();
  const { data, loading, error, refresh } = useLive(async () => {
    const [stores, alerts] = await Promise.all([fetchStoreHealth(), fetchAlerts(activeStoreId, ['open', 'acknowledged'])]);
    return { stores, alerts };
  }, [activeStoreId], { stores: [] as StoreHealthRow[], alerts: [] as Awaited<ReturnType<typeof fetchAlerts>> }, Boolean(tenantId));

  if (!tenantId) return <NoStore />;
  const here = data.stores.find((s) => s.store_id === activeStoreId);
  const critical = data.alerts.filter((a) => a.severity === 'critical').length;

  const links = [
    { href: '/manager/alerts', label: 'Alerts and approvals', hint: `${data.alerts.length} open alerts · ${here?.awaitingApproval ?? 0} to approve`, icon: Bell },
    { href: '/manager/procurement', label: 'Procurement', hint: here?.awaitingApproval ? `${eur(here.awaitingApprovalValue)} awaiting approval` : 'Requisitions and SAP batches', icon: Package },
    { href: '/manager/analytics', label: 'Performance', hint: 'Replenishment, vendors, counts, expiry', icon: BarChart3 },
  ];

  return (
    <div className="space-y-3">
      <div>
        <h1 className="text-base font-semibold">Manager</h1>
        <p className="text-xs text-[#667085]">{activeStoreName}</p>
      </div>
      <ErrorBanner error={error} onRetry={refresh} />
      <MorningList />
      {loading && !data.stores.length ? <Loading /> : (
        <>
          <div className="stat-strip grid grid-cols-2">
            <Stat label="Critical alerts" value={critical} tone={critical ? 'critical' : 'good'} />
            <Stat label="Items at risk" value={here?.atRisk ?? 0} tone={here?.atRisk ? 'warning' : 'good'} />
            <Stat label="Open actions" value={here?.openCases ?? 0} />
            <Stat label="SAP differences" value={here?.sapDifferences ?? 0} tone={here?.sapDifferences ? 'critical' : 'good'} />
          </div>

          <div className="bg-white rounded-[8px] border border-[#E4E7EC] divide-y divide-[#F2F4F7]">
            {links.map(({ href, label, hint, icon: Icon }) => (
              <Link key={href} href={href} className="flex items-center gap-3 p-3">
                <Icon className="w-4 h-4 text-[#14706B]" />
                <span className="flex-1">
                  <span className="block text-sm font-semibold">{label}</span>
                  <span className="block text-2xs text-[#667085]">{hint}</span>
                </span>
                <ChevronRight className="w-4 h-4 text-[#667085]" />
              </Link>
            ))}
          </div>

          {data.stores.length > 1 && (
            <section className="space-y-2">
              <h2 className="text-xs font-semibold text-[#667085]">Your stores</h2>
              {data.stores.map((s) => (
                <div key={s.store_id} className="bg-white rounded-[8px] border border-[#E4E7EC] p-3">
                  <p className="text-sm font-semibold">{s.store_name}</p>
                  <p className="text-2xs text-[#667085]">
                    <span className={s.critical ? 'text-[#B42318] font-semibold' : ''}>{s.critical} critical</span> · {s.atRisk} at risk · {s.lowConfidence} low confidence · {s.openCases} open actions
                  </p>
                </div>
              ))}
            </section>
          )}
        </>
      )}
    </div>
  );
}
