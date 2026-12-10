'use client';

// /src/app/(desktop)/replenishment/page.tsx
// Fulfillment options for one reorder alert, all from live data:
//   1. transfer from a store that can spare the stock (its stock above its own
//      reorder point / safety stock),
//   2. a vendor requisition (level 2: in the daily SAP batch; level 1: raised in SAP by a buyer), priced and rounded by the
//      primary purchasing-info record,
//   3. an urgent requisition, outside the daily batch (managers).
// The comparison shows whether each option arrives before the item runs out.

import React, { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useToast } from '@/hooks/useToast';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { PageHeader, ErrorBanner, Card, NoStore, Loading, ReasonDialog } from '@/components/ui/Live';
import { useLive, must, num, qty, eur, humanize } from '@/lib/live';
import { spareQty } from '@/components/domain/NetworkPositionMatrix';
import {
  fetchAlerts, sortAlerts, fetchVendorTerms, roundOrderQty, procurementAction, emergencyPo, urgentRequisitionMessage, AlertRow, VendorTerms,
  ALERT_TYPE_LABEL, PROCUREMENT_MANAGER_ROLES, PROCUREMENT_PLANNER_ROLES,
} from '@/lib/procurement';
import { ArrowLeft, RefreshCw, Truck, ShoppingCart, Zap } from 'lucide-react';

interface Donor { store_id: string; store_name: string | null; available_qty: number | null; reorder_point: number | null; safety_stock: number | null; stock_status: string; uom: string | null; spare: number }
interface Options { donors: Donor[]; vendor: VendorTerms | null; vendorError: string | null }

const SEV_BADGE: Record<string, 'critical' | 'warning' | 'info' | 'neutral'> = { critical: 'critical', high: 'warning', medium: 'info', low: 'neutral' };

function arrivesInTime(leadDays: number | null, runout: number | null) {
  if (leadDays == null) return null;
  if (runout == null) return true;
  return leadDays <= runout;
}

export default function ReplenishmentOptionsPage() {
  const { tenantId, activeStoreId, activeStoreName, verifiedRole } = useStoreContext();
  const { toast } = useToast();
  const canPlan = PROCUREMENT_PLANNER_ROLES.has(verifiedRole ?? '');
  const canApprove = PROCUREMENT_MANAGER_ROLES.has(verifiedRole ?? '');
  const enabled = Boolean(tenantId && activeStoreId);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('alert');
    if (id) setSelectedId(id);
  }, []);

  const alertsLive = useLive(async () => sortAlerts(await fetchAlerts(activeStoreId, ['open', 'acknowledged'])), [activeStoreId], [] as AlertRow[], enabled);
  const alert = alertsLive.data.find((a) => a.id === selectedId) ?? null;

  const opts = useLive<Options>(async () => {
    const a = alert!;
    const [network, vendor] = await Promise.all([
      supabase.from('v_inventory_planning')
        .select('store_id, store_name, available_qty, reorder_point, safety_stock, stock_status, uom')
        .eq('material_id', a.material_id).neq('store_id', a.store_id),
      fetchVendorTerms(a.material_id).then((v) => ({ v, e: null as string | null }), (e) => ({ v: null, e: String(e?.message ?? e) })),
    ]);
    const donors = (must(network) as Omit<Donor, 'spare'>[])
      .map((n) => ({ ...n, available_qty: num(n.available_qty), spare: spareQty(n) ?? 0 }))
      .filter((n) => n.spare > 0)
      .sort((x, y) => y.spare - x.spare);
    return { donors, vendor: vendor.v, vendorError: vendor.e };
  }, [alert?.id], { donors: [], vendor: null, vendorError: null }, Boolean(alert));

  const [transferQty, setTransferQty] = useState('');
  const [donorId, setDonorId] = useState('');
  const [orderQty, setOrderQty] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [emergencyOpen, setEmergencyOpen] = useState(false);

  // Defaults follow the selected alert.
  useEffect(() => {
    if (!alert) return;
    setOrderQty(alert.recommended_qty != null ? String(alert.recommended_qty) : '');
  }, [alert?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const d = opts.data.donors[0];
    setDonorId(d?.store_id ?? '');
    if (d && alert) setTransferQty(String(Math.min(d.spare, Math.ceil(alert.recommended_qty ?? d.spare))));
  }, [opts.data.donors]); // eslint-disable-line react-hooks/exhaustive-deps

  const donor = opts.data.donors.find((d) => d.store_id === donorId) ?? null;
  const v = opts.data.vendor;
  const requested = Number(orderQty);
  const rounded = v && requested > 0 ? roundOrderQty(requested, v.rounding_value, v.min_order_qty) : null;
  const vendorInTime = arrivesInTime(v?.planned_delivery_days ?? null, alert?.runout_days ?? null);

  const done = (msg: string, note?: string) => {
    toast({ type: 'success', title: msg, description: note });
    setSelectedId(null);
    window.history.replaceState(null, '', '/replenishment');
    alertsLive.refresh();
  };
  const fail = (err: string) => { toast({ type: 'error', title: 'Not done', description: err }); return err; };

  const list = useMemo(() => alertsLive.data, [alertsLive.data]);

  if (!tenantId) return <NoStore />;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Fulfillment options"
        subtitle={`${activeStoreName ?? ''} · compare a store transfer, a vendor requisition and an emergency order for each reorder alert`}
        actions={<Button variant="ghost" size="sm" onClick={alertsLive.refresh} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>Refresh</Button>}
      />
      <ErrorBanner error={alertsLive.error} onRetry={alertsLive.refresh} />

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Card title={`Open alerts (${list.length})`} className="lg:col-span-1">
          {alertsLive.loading && !list.length ? <Loading /> : list.length === 0 ? (
            <p className="text-xs text-[#667085]">No open reorder alerts for this store.</p>
          ) : (
            <ul className="divide-y divide-[#F2F4F7] -my-2">
              {list.map((a) => (
                <li key={a.id}>
                  <button
                    onClick={() => { setSelectedId(a.id); window.history.replaceState(null, '', `/replenishment?alert=${a.id}`); }}
                    className={`w-full text-left py-2 px-2 rounded-[6px] ${a.id === selectedId ? 'bg-[#E8F4F3]' : 'hover:bg-[#F9FAFB]'}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[#101828] truncate">{a.material_master?.description ?? a.material_master?.sku}</span>
                      <Badge status={SEV_BADGE[a.severity] ?? 'neutral'} size="sm">{a.severity}</Badge>
                    </div>
                    <p className="text-[11px] text-[#667085]">
                      <span className="font-mono">{a.material_master?.sku}</span> · {qty(a.current_stock, a.uom)} left · {a.runout_days != null ? `${a.runout_days.toFixed(1)} days` : 'no sales rate'}
                    </p>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <div className="lg:col-span-2 space-y-4">
          {!alert ? (
            <Card>
              <p className="text-xs text-[#667085] py-6 text-center">
                {selectedId && !alertsLive.loading ? 'That alert is no longer open. ' : ''}Choose an alert to compare how to fulfil it.
              </p>
            </Card>
          ) : (
            <>
              <Card
                title={alert.material_master?.description ?? alert.material_master?.sku ?? 'Item'}
                actions={<Link href="/dashboard" className="text-xs font-semibold text-[#14706B] flex items-center gap-1"><ArrowLeft className="w-3 h-3" /> Replenishment</Link>}
              >
                <dl className="grid grid-cols-2 md:grid-cols-5 gap-3 text-xs">
                  <div><dt className="text-[#667085]">Why</dt><dd>{ALERT_TYPE_LABEL[alert.alert_type] ?? humanize(alert.alert_type)}</dd></div>
                  <div><dt className="text-[#667085]">In stock</dt><dd className="font-mono">{qty(alert.current_stock, alert.uom)}</dd></div>
                  <div><dt className="text-[#667085]">Reorder point</dt><dd className="font-mono">{qty(alert.reorder_point)}</dd></div>
                  <div><dt className="text-[#667085]">Runs out in</dt><dd className="font-mono">{alert.runout_days != null ? `${alert.runout_days.toFixed(1)} d` : '—'}</dd></div>
                  <div><dt className="text-[#667085]">Engine suggests</dt><dd className="font-mono">{qty(alert.recommended_qty, alert.uom)}</dd></div>
                </dl>
                {alert.blocked_reason && <p className="text-[11px] text-[#B54708] mt-2">{alert.blocked_reason}</p>}
              </Card>
              <ErrorBanner error={opts.error} onRetry={opts.refresh} />

              {opts.loading ? <Loading label="Comparing options…" /> : (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {/* 1. Store transfer */}
                  <div className="op-card p-4 bg-white border border-[#E4E7EC] rounded-[8px] space-y-2 flex flex-col">
                    <h3 className="text-sm font-semibold flex items-center gap-1.5"><Truck className="w-4 h-4 text-[#14706B]" /> Transfer from a store</h3>
                    {opts.data.donors.length === 0 ? (
                      <p className="text-xs text-[#667085] flex-1">No other store has stock above its own reorder point for this item.</p>
                    ) : (
                      <>
                        <select value={donorId} onChange={(e) => setDonorId(e.target.value)} className="text-xs border border-[#D0D5DD] rounded-[6px] px-2 py-1.5">
                          {opts.data.donors.map((d) => <option key={d.store_id} value={d.store_id}>{d.store_name} · can spare {d.spare}</option>)}
                        </select>
                        <label className="text-[11px] text-[#667085]">Quantity
                          <input type="number" min={1} max={donor?.spare} value={transferQty} onChange={(e) => setTransferQty(e.target.value)}
                            className="mt-0.5 w-full text-xs font-mono border border-[#D0D5DD] rounded-[6px] px-2 py-1" />
                        </label>
                        <p className="text-[11px] text-[#667085] flex-1">
                          No purchase cost. {donor?.store_name} keeps {qty((donor?.available_qty ?? 0) - Number(transferQty || 0))} after sending.
                          A manager approves; pick and receive tasks go to both stores. The stock transport is booked in SAP by your SAP team (not posted automatically).
                        </p>
                        <Button
                          size="sm" disabled={!canPlan || Boolean(busy) || !donor || !(Number(transferQty) > 0) || Number(transferQty) > (donor?.spare ?? 0)}
                          isLoading={busy === 'transfer'}
                          onClick={async () => {
                            setBusy('transfer');
                            const { error } = await procurementAction({ action: 'request_transfer', alert_id: alert.id, source_store_id: donorId, qty: Number(transferQty) });
                            setBusy(null);
                            if (error) fail(error); else done('Transfer requested', 'A manager approves it on the Replenishment page.');
                          }}
                        >
                          Request transfer
                        </Button>
                      </>
                    )}
                  </div>

                  {/* 2. Vendor requisition */}
                  <div className="op-card p-4 bg-white border border-[#E4E7EC] rounded-[8px] space-y-2 flex flex-col">
                    <h3 className="text-sm font-semibold flex items-center gap-1.5"><ShoppingCart className="w-4 h-4 text-[#14706B]" /> Vendor requisition</h3>
                    {!v ? (
                      <p className="text-xs text-[#B54708] flex-1">
                        {opts.data.vendorError ?? 'No active primary vendor for this item. Maintain the purchasing info record in SAP and run the master-data sync.'}
                      </p>
                    ) : (
                      <>
                        <p className="text-xs">{v.vendor_name} <span className="font-mono text-[#667085]">({v.vendor_code})</span></p>
                        <label className="text-[11px] text-[#667085]">Quantity
                          <input type="number" min={1} value={orderQty} onChange={(e) => setOrderQty(e.target.value)}
                            className="mt-0.5 w-full text-xs font-mono border border-[#D0D5DD] rounded-[6px] px-2 py-1" />
                        </label>
                        <dl className="text-[11px] grid grid-cols-2 gap-1 flex-1">
                          <dt className="text-[#667085]">Ordered (MOQ {v.min_order_qty ?? '—'}, pack {v.rounding_value ?? '—'})</dt><dd className="font-mono text-right">{rounded ?? '—'}</dd>
                          <dt className="text-[#667085]">Cost</dt><dd className="font-mono text-right">{rounded != null && v.contract_net_price != null ? eur(rounded * v.contract_net_price) : 'no contract price'}</dd>
                          <dt className="text-[#667085]">Delivery</dt><dd className="font-mono text-right">{v.planned_delivery_days != null ? `${v.planned_delivery_days} d` : '—'}</dd>
                        </dl>
                        {vendorInTime === false && <p className="text-[11px] text-[#B42318]">Arrives after the item runs out.</p>}
                        <Button
                          size="sm" variant="secondary" disabled={!canPlan || Boolean(busy) || !(requested > 0)} isLoading={busy === 'stage'}
                          onClick={async () => {
                            setBusy('stage');
                            const { error } = await procurementAction({ action: 'stage_from_alert', alert_id: alert.id, qty: requested });
                            setBusy(null);
                            if (error) fail(error); else done('Requisition staged', 'Sent to SAP in the daily batch once a manager approves it.');
                          }}
                        >
                          Stage for daily SAP batch
                        </Button>
                      </>
                    )}
                  </div>

                  {/* 3. Urgent requisition */}
                  <div className="op-card p-4 bg-white border border-[#E4E7EC] rounded-[8px] space-y-2 flex flex-col">
                    <h3 className="text-sm font-semibold flex items-center gap-1.5"><Zap className="w-4 h-4 text-[#B54708]" /> Urgent requisition now</h3>
                    <p className="text-[11px] text-[#667085] flex-1">
                      Approves the requisition as urgent, outside the daily batch, with the same vendor, quantity and price. In level 2 it is sent to SAP
                      now as a purchase requisition; in level 1 you raise it in SAP. Needs a manager and a written justification.
                    </p>
                    <Button size="sm" variant="danger" disabled={!canApprove || !v || Boolean(busy) || !(requested > 0)} onClick={() => setEmergencyOpen(true)}>
                      Create urgent requisition
                    </Button>
                    {!canApprove && <p className="text-[11px] text-[#667085]">Managers only.</p>}
                  </div>
                </div>
              )}
              {!canPlan && <p className="text-xs text-[#667085]">You can compare options. Acting on them needs a planner, buyer or manager role.</p>}
            </>
          )}
        </div>
      </div>

      <ReasonDialog
        open={emergencyOpen && Boolean(alert)}
        title="Create urgent requisition"
        description={alert ? `${rounded ?? orderQty} × ${alert.material_master?.description ?? alert.material_master?.sku} from ${v?.vendor_name ?? 'the primary vendor'}. Recorded against your name.` : undefined}
        label="Business justification"
        confirmLabel="Create urgent requisition"
        minLength={5}
        onCancel={() => setEmergencyOpen(false)}
        onSubmit={async (reason) => {
          if (!alert) return null;
          setBusy('emergency');
          const staged = await procurementAction({ action: 'stage_from_alert', alert_id: alert.id, qty: requested });
          if (staged.error || !staged.data?.staged_pr_id) { setBusy(null); return fail(staged.error ?? 'Could not stage the requisition'); }
          const po = await emergencyPo(staged.data.staged_pr_id, reason);
          setBusy(null);
          if (po.error || po.data?.error) {
            // The requisition stays staged so the need is not lost.
            alertsLive.refresh();
            return fail(`${po.error ?? po.data?.error} The requisition was staged and is waiting for approval instead.`);
          }
          setEmergencyOpen(false);
          const m = urgentRequisitionMessage(po.data);
          done(m.title, m.description);
          return null;
        }}
      />
    </div>
  );
}
