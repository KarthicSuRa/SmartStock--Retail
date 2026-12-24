'use client';

// /src/components/domain/ProcurementCenter.tsx
// Every requisition and transfer raised from reorder alerts, by stage, with
// approval and rejection for managers. The purchasing level (docs/DECISIONS.md,
// decision 0) decides what happens next:
//   Level 1 Recommend (default): a buyer raises approved rows in SAP and marks
//     them "Raised in SAP"; approved rows can be downloaded as CSV.
//   Level 2 SAP requisitions: approved rows are created in SAP by the batch.
// Administrators change the level. Used by /procurement and /manager/procurement.

import { translateString } from '@/i18n/runtime';
import React, { useMemo, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useToast } from '@/hooks/useToast';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { PageHeader, ErrorBanner, Stat, Card, NoStore, Loading, ReasonDialog } from '@/components/ui/Live';
import { useLive, must, qty, eur, humanize, downloadCsv } from '@/lib/live';
import { formatAgo, invokeFunction } from '@/lib/operations';
import {
  fetchStagedPrs, procurementAction, emergencyPo, StagedPrRow, prStatusLabel,
  PROCUREMENT_MANAGER_ROLES, PROCUREMENT_PLANNER_ROLES, fetchPurchasingSettings, setPurchasingMode,
  markRaisedInSap, releaseToSap, approvedRequisitionCsvRows, urgentRequisitionMessage, PURCHASING_MODE_LABEL,
  PurchasingMode, PurchasingSettings,
} from '@/lib/procurement';
import { RefreshCw, Send, Download } from 'lucide-react';

const ADMIN_ROLES = new Set(['system_admin', 'tenant_admin', 'admin', 'integration_admin']);

type Tab = 'awaiting' | 'approved' | 'sent' | 'failed' | 'closed';
const TAB_STATUSES: Record<Tab, string[]> = {
  awaiting: ['staged', 'manager_review'],
  approved: ['approved'],
  sent: ['raised_in_sap', 'submitted_to_erp', 'erp_accepted', 'completed'],
  failed: ['erp_rejected'],
  closed: ['rejected'],
};
const TAB_LABEL: Record<Tab, string> = {
  awaiting: 'Awaiting approval', approved: 'Approved', sent: 'Raised in SAP', failed: 'Rejected by SAP', closed: 'Rejected here',
};

interface Batch { id: string; batch_type: string; status: string; started_at: string | null; completed_at: string | null; items_total: number | null; items_success: number | null; items_failed: number | null; created_at: string }

export function ProcurementCenter() {
  const { tenantId, activeStoreId, activeStoreName, verifiedRole } = useStoreContext();
  const { toast } = useToast();
  const canApprove = PROCUREMENT_MANAGER_ROLES.has(verifiedRole ?? '');
  const canRaise = PROCUREMENT_PLANNER_ROLES.has(verifiedRole ?? '');
  const isAdmin = ADMIN_ROLES.has(verifiedRole ?? '');
  const [scope, setScope] = useState<'store' | 'all'>('store');
  const [tab, setTab] = useState<Tab>('awaiting');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<StagedPrRow[] | null>(null);
  const [emergency, setEmergency] = useState<StagedPrRow | null>(null);
  const [raising, setRaising] = useState<StagedPrRow | null>(null);
  const [sapRef, setSapRef] = useState('');
  const [changingMode, setChangingMode] = useState<PurchasingMode | null>(null);

  const storeFilter = scope === 'store' ? activeStoreId : null;
  const enabled = Boolean(tenantId && (scope === 'all' || activeStoreId));
  const prs = useLive(() => fetchStagedPrs(storeFilter, 30), [storeFilter], [] as StagedPrRow[], enabled);
  const settings = useLive<PurchasingSettings | null>(fetchPurchasingSettings, [], null, Boolean(tenantId));
  const mode: PurchasingMode | null = settings.data?.mode ?? null;
  const batches = useLive<Batch[]>(async () => must(await supabase
    .from('execution_batches')
    .select('id, batch_type, status, started_at, completed_at, items_total, items_success, items_failed, created_at')
    .order('created_at', { ascending: false }).limit(10)) as Batch[], [], [], Boolean(tenantId));

  const directory = useLive<{ user_id: string; display_name: string | null }[]>(async () => {
    const { data, error } = await supabase.rpc('tenant_directory');
    if (error) return [];
    return (data ?? []) as { user_id: string; display_name: string | null }[];
  }, [], [], Boolean(tenantId));
  const names = useMemo(() => new Map(directory.data.map((u) => [u.user_id, u.display_name ?? 'a colleague'])), [directory.data]);

  const rows = useMemo(() => prs.data.filter((p) => TAB_STATUSES[tab].includes(p.status)), [prs.data, tab]);
  if (!tenantId) return <NoStore />;

  const by = (t: Tab) => prs.data.filter((p) => TAB_STATUSES[t].includes(p.status));
  const value = (list: StagedPrRow[]) => list.reduce((s, p) => s + (p.estimated_total_price ?? 0), 0);
  const approvedForSap = by('approved').filter((p) => p.fulfillment_method !== 'STO');
  const selectedRows = rows.filter((p) => selected.has(p.id));

  const refresh = () => { prs.refresh(); batches.refresh(); settings.refresh(); setSelected(new Set()); };

  // Quantities the approver has changed, by requisition.
  const [amounts, setAmounts] = useState<Record<string, string>>({});

  const approveSelected = async () => {
    setBusy('approve');
    const results = await Promise.all(selectedRows.map((p) => procurementAction({
      action: 'approve_pr', staged_pr_id: p.id, ...(amounts[p.id] ? { qty: Number(amounts[p.id]) } : {}),
    })));
    setBusy(null);
    const failed = results.filter((r) => r.error);
    if (failed.length) toast({ type: 'error', title: `${failed.length} of ${results.length} not approved`, description: failed[0].error ?? undefined });
    else toast({ type: 'success', title: `${results.length} approved`, description: mode === 'SAP_REQUISITIONS'
      ? 'Requisitions go to SAP in the next batch; transfers create store tasks.'
      : 'Raise them in SAP and mark them Raised in SAP; transfers create store tasks.' });
    refresh();
  };

  const releaseBatch = async () => {
    setBusy('batch');
    const { data, error } = await invokeFunction<{ status: string; items_success?: number; items_failed?: number; message?: string }>('erp-batch-execute', {});
    setBusy(null);
    if (error) toast({ type: 'error', title: 'SAP batch not sent', description: error });
    else toast({ type: data?.status === 'success' ? 'success' : 'warning', title: `SAP batch: ${humanize(data?.status)}`, description: data?.message ?? `${data?.items_success ?? 0} created, ${data?.items_failed ?? 0} failed` });
    refresh();
  };

  const downloadApproved = () => downloadCsv('approved-requisitions.csv', approvedRequisitionCsvRows(approvedForSap));

  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <div className="space-y-5">
      <PageHeader
        title="Procurement"
        subtitle="Requisitions and transfers raised from reorder alerts, last 30 days plus everything still open"
        actions={
          <>
            <select value={scope} onChange={(e) => { setScope(e.target.value as 'store' | 'all'); setSelected(new Set()); }}
              className="text-xs border border-[#D0D5DD] rounded-[6px] px-2 py-1.5" aria-label="Scope">
              <option value="store">{activeStoreName ?? 'This store'}</option>
              <option value="all">All my stores</option>
            </select>
            <Button variant="ghost" size="sm" onClick={refresh} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>Refresh</Button>
            <Button variant="secondary" size="sm" disabled={!prs.data.length} leftIcon={<Download className="w-3.5 h-3.5" />}
              onClick={() => downloadCsv('procurement.csv', prs.data.map((p) => ({
                store: p.stores?.name, sku: p.sku, description: p.description, qty: p.qty_rounded, uom: p.uom, method: p.fulfillment_method,
                vendor: p.vendor_master?.vendor_code, source_store: p.source?.name, value: p.estimated_total_price, currency: p.currency,
                status: p.status, sap_pr: p.erp_pr_number, sap_po: p.erp_po_number, created: p.created_at,
              })))}>
              Export
            </Button>
          </>
        }
      />
      <ErrorBanner error={prs.error} onRetry={refresh} />
      <ErrorBanner error={settings.error} onRetry={settings.refresh} />

      {mode && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-[#D0D5DD] bg-white px-3 py-2 text-xs">
          <span>
            <span className="font-semibold text-[#101828]">{PURCHASING_MODE_LABEL[mode]}</span>
            <span className="text-[#667085]">
              {mode === 'RECOMMEND'
                ? ' · SmartStock recommends. A buyer raises approved requisitions in SAP and marks them Raised in SAP. Nothing is written to SAP.'
                : ' · Approved requisitions are created as purchase requisitions in SAP.'}
              {settings.data?.changed_at ? ` Changed ${formatAgo(settings.data.changed_at)}${settings.data.reason ? `: ${settings.data.reason}` : ''}.` : ''}
            </span>
          </span>
          {isAdmin && (
            <Button size="sm" variant="secondary" onClick={() => setChangingMode(mode === 'RECOMMEND' ? 'SAP_REQUISITIONS' : 'RECOMMEND')}>
              {mode === 'RECOMMEND' ? 'Switch to SAP requisitions' : 'Switch to Recommend'}
            </Button>
          )}
        </div>
      )}

      <div className="stat-strip grid grid-cols-2 lg:grid-cols-4">
        <Stat label="Awaiting approval" value={by('awaiting').length} hint={eur(value(by('awaiting')))} tone={by('awaiting').length ? 'warning' : 'neutral'} />
        <Stat label={mode === 'SAP_REQUISITIONS' ? 'Approved, not yet in SAP' : 'Approved, to raise in SAP'} value={approvedForSap.length} hint={approvedForSap.length ? eur(value(approvedForSap)) : (mode === 'SAP_REQUISITIONS' ? 'Batch is empty' : 'Nothing to raise')} />
        <Stat label={mode === 'SAP_REQUISITIONS' ? 'In SAP' : 'Raised in SAP'} value={by('sent').length} hint={eur(value(by('sent')))} />
        <Stat label="Rejected by SAP" value={by('failed').length} tone={by('failed').length ? 'critical' : 'good'} />
      </div>

      <Card
        title={
          <div className="flex flex-wrap gap-1.5">
            {(Object.keys(TAB_LABEL) as Tab[]).map((t) => (
              <button key={t} onClick={() => { setTab(t); setSelected(new Set()); }}
                className={`px-2.5 py-1 rounded-full text-2xs font-semibold border ${tab === t ? 'bg-[#14706B] text-white border-[#14706B]' : 'bg-white text-[#475467] border-[#D0D5DD]'}`}>
                {TAB_LABEL[t]} ({by(t).length})
              </button>
            ))}
          </div>
        }
        actions={(canApprove || (canRaise && tab === 'approved' && mode === 'RECOMMEND')) ? (
          <div className="flex gap-1.5">
            {tab === 'awaiting' && canApprove && (
              <>
                <Button size="sm" disabled={!selectedRows.length || Boolean(busy)} isLoading={busy === 'approve'} onClick={approveSelected}>Approve ({selectedRows.length})</Button>
                <Button size="sm" variant="ghost" disabled={!selectedRows.length || Boolean(busy)} onClick={() => setRejecting(selectedRows)}>Reject</Button>
              </>
            )}
            {tab === 'approved' && mode === 'RECOMMEND' && (
              <Button size="sm" variant="secondary" disabled={!approvedForSap.length} onClick={downloadApproved} leftIcon={<Download className="w-3.5 h-3.5" />}>
                Download approved as CSV
              </Button>
            )}
            {tab === 'approved' && mode === 'SAP_REQUISITIONS' && canApprove && (
              <Button size="sm" disabled={!approvedForSap.length || Boolean(busy)} isLoading={busy === 'batch'} onClick={releaseBatch} leftIcon={<Send className="w-3.5 h-3.5" />}>
                Send approved to SAP now
              </Button>
            )}
          </div>
        ) : null}
      >
        {prs.loading && !prs.data.length ? <Loading /> : rows.length === 0 ? (
          <p className="text-xs text-[#667085] py-4 text-center">Nothing here.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-2xs text-[#667085] border-b border-[#EAECF0]">
                  {canApprove && tab === 'awaiting' && (
                    <th className="py-2 pr-2 w-6">
                      <input type="checkbox" aria-label="Select all" checked={selectedRows.length === rows.length}
                        onChange={(e) => setSelected(e.target.checked ? new Set(rows.map((r) => r.id)) : new Set())} />
                    </th>
                  )}
                  <th className="py-2 pr-3">Item</th>
                  {scope === 'all' && <th className="py-2 pr-3">Store</th>}
                  <th className="py-2 pr-3 text-right">Qty</th>
                  <th className="py-2 pr-3">From</th>
                  <th className="py-2 pr-3 text-right">Value</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">SAP document</th>
                  <th className="py-2">Raised</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F2F4F7]">
                {rows.map((p) => (
                  <tr key={p.id}>
                    {canApprove && tab === 'awaiting' && (
                      <td className="py-2 pr-2"><input type="checkbox" aria-label={`Select ${p.sku}`} checked={selected.has(p.id)} onChange={() => toggle(p.id)} /></td>
                    )}
                    <td className="py-2 pr-3">
                      <p className="font-semibold text-[#101828]">{p.description ?? p.sku}</p>
                      <p className="text-2xs text-[#667085]"><span className="font-mono">{p.sku}</span>{p.urgency_reason ? ` · ${humanize(p.urgency_reason)}` : ''}</p>
                    </td>
                    {scope === 'all' && <td className="py-2 pr-3">{p.stores?.name ?? '—'}</td>}
                    <td className="py-2 pr-3 text-right font-mono whitespace-nowrap">
                      {canApprove && tab === 'awaiting' && p.fulfillment_method !== 'STO' ? (
                        <>
                          <input type="number" min={0} inputMode="decimal" aria-label={`Quantity for ${p.sku}`}
                            value={amounts[p.id] ?? String(p.qty_rounded ?? p.qty_requested ?? '')}
                            onChange={(e) => setAmounts({ ...amounts, [p.id]: e.target.value })}
                            className="w-20 border border-[#D0D5DD] rounded px-1.5 py-0.5 text-right" /> {p.uom}
                        </>
                      ) : qty(p.qty_rounded ?? p.qty_requested, p.uom)}
                    </td>
                    <td className="py-2 pr-3">
                      {p.fulfillment_method === 'STO'
                        ? <>Transfer · {p.source?.name ?? 'store'}</>
                        : p.vendor_master ? <>{p.vendor_master.vendor_name} <span className="font-mono text-[#667085]">{p.vendor_master.vendor_code}</span></> : '—'}
                      {p.fulfillment_method === 'EMERGENCY_PO' && <Badge status="warning" size="sm" className="ml-1">Emergency</Badge>}
                    </td>
                    <td className="py-2 pr-3 text-right font-mono">{p.estimated_total_price != null ? eur(p.estimated_total_price) : '—'}</td>
                    <td className="py-2 pr-3">
                      <span>{prStatusLabel(p)}</span>
                      {p.status === 'erp_rejected' && p.erp_document_status && <p className="text-2xs text-[#B42318]">{p.erp_document_status}</p>}
                      {p.status === 'rejected' && p.erp_document_status && <p className="text-2xs text-[#667085]">{p.erp_document_status.replace(/^REJECTED: /, '')}</p>}
                    </td>
                    <td className="py-2 pr-3 font-mono text-2xs">
                      {p.status === 'raised_in_sap'
                        ? (p.sap_reference ? `SAP ${p.sap_reference}` : 'No SAP number given')
                        : p.erp_po_number ? `PO ${p.erp_po_number}` : p.erp_pr_number ? `PR ${p.erp_pr_number}` : '—'}
                      {p.status === 'raised_in_sap' && p.raised_at && (
                        <span className="block font-sans text-[#667085]">Raised {formatAgo(p.raised_at)}{p.raised_by ? ` by ${names.get(p.raised_by) ?? 'a colleague'}` : ''}</span>
                      )}
                    </td>
                    <td className="py-2 text-2xs text-[#667085]">
                      {formatAgo(p.created_at)}
                      {canApprove && tab === 'approved' && mode === 'SAP_REQUISITIONS' && p.status === 'approved' && p.fulfillment_method !== 'STO'
                        && settings.data?.changed_at && (!p.approved_at || p.approved_at < settings.data.changed_at) && (
                        <button className="block text-[#14706B] font-semibold mt-0.5" title="Approved before the switch to SAP requisitions, so it is not sent automatically"
                          onClick={async () => {
                            if (!window.confirm(translateString('Send this requisition to SAP? Only do this if nobody has already raised it in SAP by hand.'))) return;
                            const { data, error } = await releaseToSap(p.id);
                            if (error || data?.error) toast({ type: 'error', title: 'Not released', description: error ?? data?.error });
                            else { toast({ type: 'success', title: 'Released', description: data?.note ?? 'Sent in the next requisition batch.' }); refresh(); }
                          }}>Send to SAP (approved before switch)</button>
                      )}
                      {canRaise && tab === 'approved' && mode === 'RECOMMEND' && p.fulfillment_method !== 'STO' && (
                        <button className="block text-[#14706B] font-semibold mt-0.5" onClick={() => { setSapRef(''); setRaising(p); }}>Raised in SAP</button>
                      )}
                      {canApprove && tab === 'awaiting' && p.fulfillment_method !== 'STO' && (
                        <button className="block text-[#B54708] font-semibold mt-0.5" onClick={() => setEmergency(p)}>Urgent requisition</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {mode === 'SAP_REQUISITIONS' && <Card title="SAP batch runs">
        <ErrorBanner error={batches.error} onRetry={batches.refresh} />
        {batches.data.length === 0 ? (
          <p className="text-xs text-[#667085]">No batch has run yet. Approved requisitions are sent by the scheduled batch, or by a manager with “Send approved to SAP now”.</p>
        ) : (
          <ul className="divide-y divide-[#F2F4F7] text-xs">
            {batches.data.map((b) => (
              <li key={b.id} className="py-2 flex items-center justify-between gap-2">
                <span>{humanize(b.batch_type)} · {formatAgo(b.started_at ?? b.created_at)}</span>
                <span className="flex items-center gap-2">
                  <span className="font-mono text-2xs text-[#667085]">{b.items_success ?? 0}/{b.items_total ?? 0} created{b.items_failed ? `, ${b.items_failed} failed` : ''}</span>
                  <Badge status={b.status === 'success' ? 'completed' : b.status === 'failed' ? 'critical' : b.status === 'partial_success' ? 'warning' : 'processing'} size="sm">{humanize(b.status)}</Badge>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>}

      <ReasonDialog
        open={Boolean(rejecting)}
        title={`Reject ${rejecting?.length ?? 0} requisition${rejecting?.length === 1 ? '' : 's'}`}
        description="Their reorder alerts are reopened so the need is planned again."
        confirmLabel="Reject"
        onCancel={() => setRejecting(null)}
        onSubmit={async (reason) => {
          const list = rejecting ?? [];
          const results = await Promise.all(list.map((p) => procurementAction({ action: 'reject_pr', staged_pr_id: p.id, reason })));
          const err = results.find((r) => r.error)?.error ?? null;
          if (err) return err;
          toast({ type: 'success', title: `${list.length} rejected` });
          setRejecting(null);
          refresh();
          return null;
        }}
      />
      <ReasonDialog
        open={Boolean(emergency)}
        title="Create urgent requisition"
        description={emergency ? `${qty(emergency.qty_rounded, emergency.uom)} ${emergency.description ?? emergency.sku} from ${emergency.vendor_master?.vendor_name ?? 'the vendor'}, outside the daily batch. ${mode === 'SAP_REQUISITIONS' ? 'It is sent to SAP now as a purchase requisition.' : 'It is approved for you to raise in SAP.'} Recorded against your name.` : undefined}
        label="Business justification"
        confirmLabel="Create urgent requisition"
        minLength={5}
        onCancel={() => setEmergency(null)}
        onSubmit={async (reason) => {
          if (!emergency) return null;
          const { data, error } = await emergencyPo(emergency.id, reason);
          if (error) return error;
          if (data?.error) return data.error;
          const m = urgentRequisitionMessage(data);
          toast({ type: data?.status === 'sent' ? 'success' : 'warning', title: m.title, description: m.description });
          setEmergency(null);
          refresh();
          return null;
        }}
      />
      <ReasonDialog
        open={Boolean(raising)}
        title="Mark as raised in SAP"
        description={raising ? `${qty(raising.qty_rounded, raising.uom)} ${raising.description ?? raising.sku}. Enter the SAP requisition number if you have it; it can be left empty.` : undefined}
        label="SAP requisition number (optional)"
        confirmLabel="Mark raised"
        minLength={0}
        onCancel={() => setRaising(null)}
        onSubmit={async (ref) => {
          if (!raising) return null;
          const { error } = await markRaisedInSap(raising.id, ref);
          if (error) return error;
          toast({ type: 'success', title: 'Marked raised in SAP' });
          setRaising(null);
          refresh();
          return null;
        }}
      />
      <ReasonDialog
        open={Boolean(changingMode)}
        title={changingMode === 'SAP_REQUISITIONS' ? 'Switch to level 2: SAP requisitions' : 'Switch to level 1: Recommend'}
        description={changingMode === 'SAP_REQUISITIONS'
          ? 'Approved requisitions are created in SAP from now on. Requisitions approved before this change are not sent, because they may already have been raised by hand.'
          : 'SmartStock stops creating requisitions in SAP. Approved requisitions are raised in SAP by a buyer and marked Raised in SAP.'}
        confirmLabel="Change level"
        minLength={5}
        onCancel={() => setChangingMode(null)}
        onSubmit={async (reason) => {
          if (!changingMode) return null;
          const err = await setPurchasingMode(changingMode, reason);
          if (err) return err;
          toast({ type: 'success', title: `Purchasing is now ${PURCHASING_MODE_LABEL[changingMode]}` });
          setChangingMode(null);
          refresh();
          return null;
        }}
      />
    </div>
  );
}
