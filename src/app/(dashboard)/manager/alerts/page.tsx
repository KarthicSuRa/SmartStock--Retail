'use client';

// /src/app/(dashboard)/manager/alerts/page.tsx
// Reorder alerts and requisitions awaiting approval for the active store, on
// the manager's phone. Live; actions are role-checked server-side.

import React, { useState } from 'react';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useToast } from '@/hooks/useToast';
import { AlertCard } from '@/components/alerts/AlertCard';
import { Button } from '@/components/ui/Button';
import { ErrorBanner, Loading, NoStore, ReasonDialog } from '@/components/ui/Live';
import { useLive, qty, eur } from '@/lib/live';
import {
  fetchAlerts, sortAlerts, fetchStagedPrs, procurementAction, AlertRow, StagedPrRow,
  PROCUREMENT_MANAGER_ROLES, PROCUREMENT_PLANNER_ROLES,
} from '@/lib/procurement';

export default function ManagerAlertsPage() {
  const { tenantId, activeStoreId, activeStoreName, verifiedRole } = useStoreContext();
  const { toast } = useToast();
  const canPlan = PROCUREMENT_PLANNER_ROLES.has(verifiedRole ?? '');
  const canApprove = PROCUREMENT_MANAGER_ROLES.has(verifiedRole ?? '');
  const [rejecting, setRejecting] = useState<StagedPrRow | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const { data, loading, error, refresh } = useLive(async () => {
    const [alerts, prs] = await Promise.all([fetchAlerts(activeStoreId, ['open', 'acknowledged']), fetchStagedPrs(activeStoreId, 7)]);
    return { alerts: sortAlerts(alerts), awaiting: prs.filter((p) => p.status === 'staged' || p.status === 'manager_review') };
  }, [activeStoreId], { alerts: [] as AlertRow[], awaiting: [] as StagedPrRow[] }, Boolean(tenantId && activeStoreId));

  if (!tenantId) return <NoStore />;

  const changed = (ok: string, err?: string) => {
    if (err) toast({ type: 'error', title: 'Not done', description: err });
    else { toast({ type: 'success', title: ok }); refresh(); }
  };

  return (
    <div className="space-y-3">
      <div>
        <h1 className="text-base font-semibold">Alerts</h1>
        <p className="text-xs text-[#667085]">{activeStoreName}</p>
      </div>
      <ErrorBanner error={error} onRetry={refresh} />

      {canApprove && data.awaiting.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-xs font-semibold uppercase text-[#667085]">Awaiting your approval ({data.awaiting.length})</h2>
          {data.awaiting.map((p) => (
            <div key={p.id} className="bg-white rounded-[8px] border border-[#E4E7EC] p-3 space-y-2">
              <div>
                <p className="text-sm font-semibold">{p.description ?? p.sku}</p>
                <p className="text-[11px] text-[#667085]">
                  {qty(p.qty_rounded ?? p.qty_requested, p.uom)} · {p.fulfillment_method === 'STO' ? `transfer from ${p.source?.name ?? 'store'}` : p.vendor_master?.vendor_name ?? 'no vendor'} · {p.estimated_total_price != null ? eur(p.estimated_total_price) : 'no price'}
                </p>
              </div>
              <div className="flex gap-1.5">
                <Button size="sm" disabled={Boolean(busy)} isLoading={busy === p.id}
                  onClick={async () => {
                    setBusy(p.id);
                    const { error: e } = await procurementAction({ action: 'approve_pr', staged_pr_id: p.id });
                    setBusy(null);
                    changed('Approved', e ?? undefined);
                  }}>
                  Approve
                </Button>
                <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => setRejecting(p)}>Reject</Button>
              </div>
            </div>
          ))}
        </section>
      )}

      <section className="space-y-2">
        <h2 className="text-xs font-semibold uppercase text-[#667085]">Reorder alerts ({data.alerts.length})</h2>
        {loading && !data.alerts.length ? <Loading /> : data.alerts.length === 0 ? (
          <p className="text-xs text-[#667085] bg-white rounded-[8px] border border-[#E4E7EC] p-4 text-center">No open reorder alerts.</p>
        ) : data.alerts.map((a) => <AlertCard key={a.id} alert={a} canAct={canPlan} onChanged={changed} />)}
      </section>

      <ReasonDialog
        open={Boolean(rejecting)}
        title="Reject requisition"
        description="The reorder alert is reopened."
        confirmLabel="Reject"
        onCancel={() => setRejecting(null)}
        onSubmit={async (reason) => {
          if (!rejecting) return null;
          const { error: e } = await procurementAction({ action: 'reject_pr', staged_pr_id: rejecting.id, reason });
          if (e) return e;
          setRejecting(null);
          changed('Rejected');
          return null;
        }}
      />
    </div>
  );
}
