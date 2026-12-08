'use client';

// /src/app/(desktop)/dashboard/page.tsx
// Replenishment radar for the active store: live reorder alerts from the
// reorder engine and the requisitions they became. Every change goes through
// the procurement-actions / erp-emergency-po Edge Functions, which check the
// caller's role; nothing here is simulated.

import React, { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useToast } from '@/hooks/useToast';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { PageHeader, ErrorBanner, Stat, Card, NoStore, Loading, ReasonDialog } from '@/components/ui/Live';
import { useLive, qty, eur, humanize } from '@/lib/live';
import { formatAgo } from '@/lib/operations';
import {
  fetchAlerts, sortAlerts, fetchStagedPrs, procurementAction, emergencyPo, AlertRow, StagedPrRow,
  ALERT_TYPE_LABEL, prStatusLabel, PROCUREMENT_MANAGER_ROLES, PROCUREMENT_PLANNER_ROLES,
} from '@/lib/procurement';
import { RefreshCw, Search } from 'lucide-react';

const SEV_BADGE: Record<string, 'critical' | 'warning' | 'info' | 'neutral'> = {
  critical: 'critical', high: 'warning', medium: 'info', low: 'neutral',
};

const PR_BADGE: Record<string, 'pending' | 'processing' | 'completed' | 'critical' | 'neutral'> = {
  staged: 'pending', manager_review: 'pending', approved: 'processing', raised_in_sap: 'completed', submitted_to_erp: 'processing',
  erp_accepted: 'completed', completed: 'completed', erp_rejected: 'critical', rejected: 'neutral',
};

type Dialog =
  | { kind: 'dismiss'; alert: AlertRow }
  | { kind: 'reject'; pr: StagedPrRow }
  | { kind: 'emergency'; pr: StagedPrRow }
  | null;

interface Data { alerts: AlertRow[]; prs: StagedPrRow[] }

/** Demand signals the engine could not use (weather, holidays, promotions, events). */
const gaps = (a: AlertRow) =>
  Object.entries(a.data_quality ?? {}).filter(([, s]) => s === 'UNAVAILABLE' || s === 'STALE').map(([k]) => humanize(k));

export default function ReplenishmentDashboard() {
  const { tenantId, activeStoreId, activeStoreName, verifiedRole } = useStoreContext();
  const { toast } = useToast();
  const canPlan = PROCUREMENT_PLANNER_ROLES.has(verifiedRole ?? '');
  const canApprove = PROCUREMENT_MANAGER_ROLES.has(verifiedRole ?? '');

  const [search, setSearch] = useState('');
  const [criticalOnly, setCriticalOnly] = useState(false);
  const [qtyEdits, setQtyEdits] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);

  const enabled = Boolean(tenantId && activeStoreId);
  const { data, loading, error, refresh } = useLive<Data>(async () => {
    const [alerts, prs] = await Promise.all([fetchAlerts(activeStoreId), fetchStagedPrs(activeStoreId)]);
    return { alerts: sortAlerts(alerts), prs };
  }, [activeStoreId], { alerts: [], prs: [] }, enabled);

  // New alerts and requisition status changes arrive without a reload.
  useEffect(() => {
    if (!enabled) return;
    const filter = `store_id=eq.${activeStoreId}`;
    const ch = supabase
      .channel(`replenishment-${activeStoreId}-${Math.random().toString(36).slice(2, 8)}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'reorder_alerts', filter }, refresh)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'staged_prs', filter }, refresh)
      .subscribe();
    return () => { supabase.removeChannel(ch); };
  }, [enabled, activeStoreId, refresh]);

  const alerts = useMemo(() => {
    const term = search.trim().toLowerCase();
    return data.alerts.filter((a) =>
      (!criticalOnly || a.severity === 'critical') &&
      (!term || `${a.material_master?.sku ?? ''} ${a.material_master?.description ?? ''}`.toLowerCase().includes(term)));
  }, [data.alerts, search, criticalOnly]);

  if (!tenantId) return <NoStore />;

  const awaiting = data.prs.filter((p) => p.status === 'staged' || p.status === 'manager_review');
  const inFlight = data.prs.filter((p) => !['staged', 'manager_review'].includes(p.status));
  const awaitingValue = awaiting.reduce((s, p) => s + (p.estimated_total_price ?? 0), 0);
  const unpricedAwaiting = awaiting.filter((p) => p.estimated_total_price == null).length;
  const sapErrors = data.prs.filter((p) => p.status === 'erp_rejected').length;

  const run = async (key: string, fn: () => Promise<{ data: any; error: string | null }>, success: string) => {
    setBusy(key);
    const { data: res, error: err } = await fn();
    setBusy(null);
    if (err) { toast({ type: 'error', title: 'Not done', description: err }); return err; }
    toast({ type: 'success', title: success, description: res?.erp_pr_number ? `SAP requisition ${res.erp_pr_number}` : res?.note });
    refresh();
    return null;
  };

  const stage = (a: AlertRow) => {
    const edited = qtyEdits[a.id];
    const q = edited != null && edited !== '' ? Number(edited) : a.recommended_qty;
    if (q == null || !Number.isFinite(q) || q <= 0) {
      toast({ type: 'warning', title: 'Enter a quantity', description: 'The engine had no recommended quantity for this item.' });
      return;
    }
    return run(`stage-${a.id}`, () => procurementAction({ action: 'stage_from_alert', alert_id: a.id, qty: q }), 'Requisition staged for approval');
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Replenishment"
        subtitle={`${activeStoreName ?? ''} · reorder alerts from the reorder engine and the requisitions raised from them`}
        actions={<Button variant="ghost" size="sm" onClick={refresh} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>Refresh</Button>}
      />
      <ErrorBanner error={error} onRetry={refresh} />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Stat label="Open reorder alerts" value={data.alerts.filter((a) => a.status !== 'staged').length} />
        <Stat label="Critical" value={data.alerts.filter((a) => a.severity === 'critical' && a.status !== 'staged').length} tone={data.alerts.some((a) => a.severity === 'critical' && a.status !== 'staged') ? 'critical' : 'good'} />
        <Stat
          label="Awaiting approval"
          value={awaiting.length}
          hint={awaiting.length ? `${eur(awaitingValue)}${unpricedAwaiting ? ` + ${unpricedAwaiting} unpriced` : ''}` : undefined}
          tone={awaiting.length ? 'warning' : 'neutral'}
        />
        <Stat label="Rejected by SAP (30 d)" value={sapErrors} tone={sapErrors ? 'critical' : 'good'} />
      </div>

      {!canPlan && (
        <p className="text-xs text-[#667085]">You can view replenishment. Staging requisitions needs a planner, buyer or manager role.</p>
      )}

      <Card
        title="Reorder alerts"
        actions={
          <div className="flex items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#98A2B3] absolute left-2 top-2" />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="SKU or name"
                className="pl-7 pr-2 py-1.5 text-xs border border-[#D0D5DD] rounded-[6px] w-44 focus:outline-none focus:border-[#14706B]" />
            </div>
            <label className="text-xs flex items-center gap-1 text-[#475467]">
              <input type="checkbox" checked={criticalOnly} onChange={(e) => setCriticalOnly(e.target.checked)} /> Critical only
            </label>
          </div>
        }
      >
        {loading && !data.alerts.length ? <Loading /> : alerts.length === 0 ? (
          <p className="text-xs text-[#667085] py-4 text-center">
            {data.alerts.length ? 'No alerts match.' : 'No open reorder alerts. The reorder engine raises one when an item falls below its reorder point.'}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[11px] uppercase text-[#667085] border-b border-[#EAECF0]">
                  <th className="py-2 pr-3">Item</th>
                  <th className="py-2 pr-3">Why</th>
                  <th className="py-2 pr-3 text-right">Stock</th>
                  <th className="py-2 pr-3 text-right">ROP / SS</th>
                  <th className="py-2 pr-3 text-right">Inbound</th>
                  <th className="py-2 pr-3 text-right">Days left</th>
                  <th className="py-2 pr-3 text-right">Order qty</th>
                  <th className="py-2">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F2F4F7]">
                {alerts.map((a) => {
                  const active = a.status === 'open' || a.status === 'acknowledged';
                  return (
                    <tr key={a.id} className="align-top">
                      <td className="py-2 pr-3">
                        <p className="font-semibold text-[#101828]">{a.material_master?.description ?? a.material_master?.sku ?? a.material_id}</p>
                        <p className="font-mono text-[11px] text-[#667085]">{a.material_master?.sku} · {formatAgo(a.generated_at)}</p>
                      </td>
                      <td className="py-2 pr-3">
                        <Badge status={SEV_BADGE[a.severity] ?? 'neutral'} size="sm">{a.severity}</Badge>
                        <p className="text-[11px] text-[#475467] mt-1">{ALERT_TYPE_LABEL[a.alert_type] ?? humanize(a.alert_type)}</p>
                        {a.blocked_reason && <p className="text-[11px] text-[#B54708] mt-0.5">{a.blocked_reason}</p>}
                        {gaps(a).length > 0 && (
                          <p className="text-[11px] text-[#B54708] mt-0.5">Signals missing or stale: {gaps(a).join(', ')}</p>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-right font-mono">{qty(a.current_stock, a.uom)}</td>
                      <td className="py-2 pr-3 text-right font-mono">{qty(a.reorder_point)} / {qty(a.safety_stock)}</td>
                      <td className="py-2 pr-3 text-right font-mono">{qty(a.inbound_qty)}</td>
                      <td className="py-2 pr-3 text-right font-mono">{a.runout_days != null ? a.runout_days.toFixed(1) : '—'}</td>
                      <td className="py-2 pr-3 text-right">
                        {active && canPlan ? (
                          <input
                            type="number" min={0} inputMode="decimal"
                            aria-label={`Order quantity for ${a.material_master?.sku ?? ''}`}
                            value={qtyEdits[a.id] ?? (a.recommended_qty != null ? String(a.recommended_qty) : '')}
                            onChange={(e) => setQtyEdits((q) => ({ ...q, [a.id]: e.target.value }))}
                            className="w-20 text-right font-mono border border-[#D0D5DD] rounded-[6px] px-1.5 py-1"
                          />
                        ) : <span className="font-mono">{qty(a.recommended_qty)}</span>}
                      </td>
                      <td className="py-2">
                        {a.status === 'staged' ? (
                          <Badge status="pending" size="sm">Requisition staged</Badge>
                        ) : canPlan ? (
                          <div className="flex flex-wrap gap-1">
                            <Button size="sm" isLoading={busy === `stage-${a.id}`} disabled={Boolean(busy)} onClick={() => stage(a)}>Stage PR</Button>
                            <Link href={`/replenishment?alert=${a.id}`} className="px-2 py-1 text-xs font-semibold text-[#14706B]">Options</Link>
                            {a.status === 'open' && (
                              <Button size="sm" variant="ghost" disabled={Boolean(busy)}
                                onClick={() => run(`ack-${a.id}`, () => procurementAction({ action: 'acknowledge_alert', alert_id: a.id }), 'Alert acknowledged')}>
                                Acknowledge
                              </Button>
                            )}
                            <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => setDialog({ kind: 'dismiss', alert: a })}>Dismiss</Button>
                          </div>
                        ) : <span className="text-[11px] text-[#667085]">{humanize(a.status)}</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title={`Requisitions awaiting approval (${awaiting.length})`}>
        {awaiting.length === 0 ? (
          <p className="text-xs text-[#667085] py-2">Nothing waiting. Staged requisitions appear here for a manager to approve.</p>
        ) : (
          <ul className="divide-y divide-[#F2F4F7] text-xs">
            {awaiting.map((p) => (
              <li key={p.id} className="py-2 flex flex-col md:flex-row md:items-center justify-between gap-2">
                <div>
                  <p className="font-semibold text-[#101828]">{p.description ?? p.sku}</p>
                  <p className="text-[11px] text-[#667085]">
                    <span className="font-mono">{p.sku}</span> · {qty(p.qty_rounded ?? p.qty_requested, p.uom)} ·{' '}
                    {p.fulfillment_method === 'STO' ? `transfer from ${p.source?.name ?? 'another store'}` : p.vendor_master ? `${p.vendor_master.vendor_name} (${p.vendor_master.vendor_code})` : 'no vendor'} ·{' '}
                    {p.estimated_total_price != null ? eur(p.estimated_total_price) : 'no price'}{p.urgency_reason ? ` · ${humanize(p.urgency_reason)}` : ''}
                  </p>
                </div>
                {canApprove ? (
                  <div className="flex flex-wrap gap-1">
                    <Button size="sm" isLoading={busy === `approve-${p.id}`} disabled={Boolean(busy)}
                      onClick={() => run(`approve-${p.id}`, () => procurementAction({ action: 'approve_pr', staged_pr_id: p.id }), 'Approved')}>
                      Approve
                    </Button>
                    {p.fulfillment_method !== 'STO' && (
                      <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => setDialog({ kind: 'emergency', pr: p })}>Urgent requisition now</Button>
                    )}
                    <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => setDialog({ kind: 'reject', pr: p })}>Reject</Button>
                  </div>
                ) : <Badge status="pending" size="sm">Waiting for a manager</Badge>}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Sent and processed (last 30 days)" actions={<Link href="/procurement" className="text-xs font-semibold text-[#14706B]">All procurement</Link>}>
        {inFlight.length === 0 ? (
          <p className="text-xs text-[#667085] py-2">No requisitions in the last 30 days.</p>
        ) : (
          <ul className="divide-y divide-[#F2F4F7] text-xs">
            {inFlight.slice(0, 25).map((p) => (
              <li key={p.id} className="py-2 flex items-center justify-between gap-2">
                <span>
                  <span className="font-semibold">{p.description ?? p.sku}</span>
                  <span className="text-[#667085]"> · {qty(p.qty_rounded ?? p.qty_requested, p.uom)} · {humanize(p.fulfillment_method)}</span>
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  {(p.erp_po_number || p.erp_pr_number || p.sap_reference) && <span className="font-mono text-[11px]">{p.erp_po_number ? `PO ${p.erp_po_number}` : p.erp_pr_number ? `PR ${p.erp_pr_number}` : `SAP ${p.sap_reference}`}</span>}
                  {p.status === 'erp_rejected' && p.erp_document_status && <span className="text-[11px] text-[#B42318]">{p.erp_document_status}</span>}
                  <Badge status={PR_BADGE[p.status] ?? 'neutral'} size="sm">{prStatusLabel(p)}</Badge>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <ReasonDialog
        open={dialog?.kind === 'dismiss'}
        title="Dismiss reorder alert"
        description="The alert is closed. The reorder engine raises a new one if the item is still below its reorder point on the next run."
        confirmLabel="Dismiss"
        onCancel={() => setDialog(null)}
        onSubmit={async (reason) => {
          if (dialog?.kind !== 'dismiss') return null;
          const e = await run(`dismiss-${dialog.alert.id}`, () => procurementAction({ action: 'dismiss_alert', alert_id: dialog.alert.id, reason }), 'Alert dismissed');
          if (!e) setDialog(null);
          return e;
        }}
      />
      <ReasonDialog
        open={dialog?.kind === 'reject'}
        title="Reject requisition"
        description="The reorder alert is reopened so the need is planned again."
        confirmLabel="Reject"
        onCancel={() => setDialog(null)}
        onSubmit={async (reason) => {
          if (dialog?.kind !== 'reject') return null;
          const e = await run(`reject-${dialog.pr.id}`, () => procurementAction({ action: 'reject_pr', staged_pr_id: dialog.pr.id, reason }), 'Requisition rejected');
          if (!e) setDialog(null);
          return e;
        }}
      />
      <ReasonDialog
        open={dialog?.kind === 'emergency'}
        title="Create urgent requisition"
        description={dialog?.kind === 'emergency' ? `Approves ${dialog.pr.description ?? dialog.pr.sku} as urgent, outside the daily batch. In level 2 it is sent to SAP now as a purchase requisition; in level 1 you raise it in SAP. It is recorded against your name.` : undefined}
        label="Business justification"
        confirmLabel="Create urgent requisition"
        minLength={5}
        onCancel={() => setDialog(null)}
        onSubmit={async (reason) => {
          if (dialog?.kind !== 'emergency') return null;
          const e = await run(`emergency-${dialog.pr.id}`, () => emergencyPo(dialog.pr.id, reason), 'Urgent requisition created');
          if (!e) setDialog(null);
          return e;
        }}
      />
    </div>
  );
}
