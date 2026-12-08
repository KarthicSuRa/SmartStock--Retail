'use client';

// /src/app/(desktop)/admin/dead-letter/page.tsx
// Failed SAP work, live:
//   * integration_outbox postings that SAP refused (DEAD_LETTER), whose outcome
//     is unknown (OUTCOME_UNKNOWN: never retried automatically, because a
//     second post would duplicate the document) or that need review;
//   * purchase requisitions the batch could not create (dead_letter_queue).
// Administrators re-queue a refused posting after fixing the cause
// (retry_outbox_message) or close an item after checking SAP
// (resolve_failed_posting). Both are audit-logged on the server.
// A MANUAL_REVIEW posting (a held count difference, decision 1) is released to
// SAP with a note (release_held_posting), or closed after checking SAP.

import React, { useState } from 'react';
import { AlertTriangle, RotateCcw, CheckCircle2 } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { PageHeader } from '@/components/domain/RoleGuard';
import { ErrorBanner, Loading, ReasonDialog } from '@/components/ui/Live';
import { useToast } from '@/hooks/useToast';
import { useStoreContext } from '@/hooks/useStoreContext';
import { supabase } from '@/lib/supabase';
import { must, useLive } from '@/lib/live';
import { formatAgo } from '@/lib/operations';

const ADMINS = new Set(['system_admin', 'tenant_admin', 'admin', 'integration_admin']);

interface OutboxRow { id: string; destination: string; operation_type: string; aggregate_type: string; aggregate_id: string; status: string; attempts: number; max_attempts: number; last_error_code: string | null; last_error_details: Record<string, any> | null; created_at: string; idempotency_key: string | null }
interface DlqRow { id: string; original_staged_pr_id: string | null; erp_entity_type: string; final_error: string; error_category: string | null; failed_at: string | null; status: string; created_at: string }

const STATUS_HELP: Record<string, string> = {
  DEAD_LETTER: 'SAP refused this or it failed too often. Fix the cause (master data, configuration), then re-queue it.',
  OUTCOME_UNKNOWN: 'SmartStock does not know whether SAP posted this. Check SAP for the document first: record it if it exists, cancel if not.',
  MANUAL_REVIEW: 'Held for review: nothing is sent to SAP until an administrator releases it, or closes it after checking SAP.',
};

/** Lists the numeric and text fields of a posting's last_error_details (for example the counted quantities of a held count difference). */
function DetailList({ details }: { details: Record<string, unknown> }) {
  const entries = Object.entries(details).filter(([, v]) => typeof v === 'number' || typeof v === 'string');
  if (entries.length === 0) return null;
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[11px]">
      {entries.map(([k, v]) => (
        <React.Fragment key={k}>
          <dt className="font-mono text-[#667085]">{k}</dt>
          <dd className="font-mono text-[#101828] break-all">{String(v)}</dd>
        </React.Fragment>
      ))}
    </dl>
  );
}

export default function DeadLetterConsolePage() {
  const { tenantId, verifiedRole } = useStoreContext();
  const canAct = Boolean(verifiedRole && ADMINS.has(verifiedRole));
  const { toast } = useToast();
  const [closing, setClosing] = useState<{ source: 'outbox' | 'dlq'; id: string; status: string; label: string } | null>(null);
  const [releasing, setReleasing] = useState<OutboxRow | null>(null);

  const data = useLive(async () => {
    const [outbox, dlq] = await Promise.all([
      supabase.from('integration_outbox').select('id, destination, operation_type, aggregate_type, aggregate_id, status, attempts, max_attempts, last_error_code, last_error_details, created_at, idempotency_key')
        .in('status', ['DEAD_LETTER', 'OUTCOME_UNKNOWN', 'MANUAL_REVIEW']).order('created_at', { ascending: false }).limit(500),
      supabase.from('dead_letter_queue').select('id, original_staged_pr_id, erp_entity_type, final_error, error_category, failed_at, status, created_at')
        .in('status', ['open', 'under_review']).order('created_at', { ascending: false }).limit(500),
    ]);
    return { outbox: must(outbox) as OutboxRow[], dlq: must(dlq) as DlqRow[] };
  }, [], { outbox: [] as OutboxRow[], dlq: [] as DlqRow[] }, Boolean(tenantId));

  const { outbox, dlq } = data.data;

  const retry = async (row: OutboxRow) => {
    const { error } = await supabase.rpc('retry_outbox_message', { p_id: row.id });
    if (error) { toast({ type: 'error', title: 'Not re-queued', description: error.message }); return; }
    toast({ type: 'success', title: 'Re-queued', description: 'The posting worker sends it on its next run.' });
    data.refresh();
  };

  const release = async (note: string): Promise<string | null> => {
    if (!releasing) return 'Nothing selected.';
    const { error } = await supabase.rpc('release_held_posting', { p_id: releasing.id, p_note: note });
    if (error) return error.message;
    toast({ type: 'success', title: 'Released', description: 'The posting worker sends it to SAP on its next run.' });
    setReleasing(null);
    data.refresh();
    return null;
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Failed SAP Work"
        subtitle="Postings SAP refused or whose outcome is unknown, and requisitions the batch could not create. Nothing here is retried blindly."
        badge={<Badge status={outbox.length + dlq.length ? 'critical' : 'healthy'} size="sm">{outbox.length + dlq.length} open</Badge>}
      />
      <ErrorBanner error={data.error} onRetry={data.refresh} />
      {!canAct && <p className="text-[11px] text-[#667085]">Only administrators can re-queue or close items.</p>}
      {data.loading && outbox.length + dlq.length === 0 ? <Loading /> : (
        <>
          <section className="space-y-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#475467]">SAP postings ({outbox.length})</h2>
            {outbox.length === 0 && <div className="op-card bg-white p-5 text-xs text-[#667085] flex items-center gap-2"><CheckCircle2 className="w-4 h-4 text-[#067647]" /> No failed postings.</div>}
            {outbox.map((r) => (
              <div key={r.id} className="op-card bg-white p-4 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge status={r.status === 'OUTCOME_UNKNOWN' ? 'warning' : 'critical'} size="sm">{r.status}</Badge>
                  <span className="text-xs font-semibold text-[#101828]">{r.operation_type} · {r.aggregate_type}</span>
                  <span className="text-[11px] font-mono text-[#667085]">{r.aggregate_id}</span>
                  <span className="text-[11px] text-[#667085] ms-auto">{formatAgo(r.created_at)} · {r.attempts}/{r.max_attempts} attempts · {r.destination}</span>
                </div>
                <p className="text-xs text-[#B42318] flex gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {r.last_error_code ?? 'Error'}: {String(r.last_error_details?.error ?? 'no detail recorded')}</p>
                <p className="text-[11px] text-[#475467]">{STATUS_HELP[r.status]}</p>
                {r.status === 'MANUAL_REVIEW' && r.last_error_details && <DetailList details={r.last_error_details} />}
                {r.idempotency_key && <p className="text-[11px] text-[#667085]">Reference to search in SAP: <span className="font-mono">{r.idempotency_key}</span></p>}
                {canAct && (
                  <div className="flex gap-2">
                    {r.status === 'DEAD_LETTER' && <button onClick={() => retry(r)} className="inline-flex items-center gap-1 px-3 h-8 rounded-lg border border-[#D0D5DD] text-xs font-semibold"><RotateCcw className="w-3.5 h-3.5" /> Re-queue</button>}
                    {r.status === 'MANUAL_REVIEW' && <button onClick={() => setReleasing(r)} className="inline-flex items-center gap-1 px-3 h-8 rounded-lg border border-[#D0D5DD] text-xs font-semibold text-[#14706B]"><CheckCircle2 className="w-3.5 h-3.5" /> Release to SAP</button>}
                    <button onClick={() => setClosing({ source: 'outbox', id: r.id, status: r.status, label: `${r.operation_type} ${r.aggregate_id}` })} className="px-3 h-8 rounded-lg border border-[#D0D5DD] text-xs font-semibold">Close after checking SAP</button>
                  </div>
                )}
              </div>
            ))}
          </section>

          <section className="space-y-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-[#475467]">Requisitions not created ({dlq.length})</h2>
            {dlq.length === 0 && <div className="op-card bg-white p-5 text-xs text-[#667085] flex items-center gap-2"><CheckCircle2 className="w-4 h-4 text-[#067647]" /> No failed requisitions.</div>}
            {dlq.map((r) => (
              <div key={r.id} className="op-card bg-white p-4 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge status="critical" size="sm">{r.error_category ?? 'FAILED'}</Badge>
                  <span className="text-xs font-semibold text-[#101828]">{r.erp_entity_type}</span>
                  {r.original_staged_pr_id && <span className="text-[11px] font-mono text-[#667085]">requisition {r.original_staged_pr_id.slice(0, 8)}</span>}
                  <span className="text-[11px] text-[#667085] ms-auto">{formatAgo(r.failed_at ?? r.created_at)}</span>
                </div>
                <p className="text-xs text-[#B42318]">{r.final_error}</p>
                <p className="text-[11px] text-[#475467]">The requisition was marked rejected. Raise it again from Procurement once the cause is fixed, then close this item.</p>
                {canAct && <button onClick={() => setClosing({ source: 'dlq', id: r.id, status: r.status, label: r.erp_entity_type })} className="px-3 h-8 rounded-lg border border-[#D0D5DD] text-xs font-semibold">Close</button>}
              </div>
            ))}
          </section>
        </>
      )}

      <ReasonDialog
        open={Boolean(releasing)}
        title={`Release ${releasing ? `${releasing.operation_type} ${releasing.aggregate_id}` : 'posting'} to SAP`}
        description="The held posting is sent to SAP on the next posting run. Check the figures above first, and say why it is right to release it."
        label="Note (what you checked)"
        confirmLabel="Release to SAP"
        minLength={5}
        onCancel={() => setReleasing(null)}
        onSubmit={release}
      />

      {closing && <CloseDialog item={closing} onCancel={() => setClosing(null)} onDone={() => { setClosing(null); data.refresh(); }} />}
    </div>
  );
}

function CloseDialog({ item, onCancel, onDone }: { item: { source: 'outbox' | 'dlq'; id: string; status: string; label: string }; onCancel: () => void; onDone: () => void }) {
  const outcomes = item.source === 'outbox'
    ? [{ v: 'COMPLETED', l: 'It is posted in SAP (enter the document number)' }, { v: 'CANCELLED', l: 'It is not in SAP and must not be posted' }]
    : [{ v: 'resolved_manual', l: 'Handled manually' }, { v: 'rejected', l: 'Not needed' }];
  const [outcome, setOutcome] = useState(outcomes[0].v);
  const [doc, setDoc] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const needsDoc = outcome === 'COMPLETED';

  const submit = async () => {
    setBusy(true);
    const { error: e } = await supabase.rpc('resolve_failed_posting', { p_source: item.source, p_id: item.id, p_outcome: outcome, p_note: note.trim(), p_document: needsDoc ? doc.trim() : null });
    setBusy(false);
    if (e) { setError(e.message); return; }
    onDone();
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" role="dialog" aria-modal="true">
      <div className="bg-white rounded-xl w-full max-w-md p-5 space-y-3">
        <h2 className="text-sm font-bold">Close {item.label}</h2>
        <div className="space-y-1.5">
          {outcomes.map((o) => (
            <label key={o.v} className="flex items-center gap-2 text-xs"><input type="radio" checked={outcome === o.v} onChange={() => setOutcome(o.v)} /> {o.l}</label>
          ))}
        </div>
        {needsDoc && <input value={doc} onChange={(e) => setDoc(e.target.value)} placeholder="SAP document number" className="w-full px-3 py-2 border border-[#D0D5DD] rounded-lg text-xs font-mono" />}
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} placeholder="What you checked or did (required)" className="w-full px-3 py-2 border border-[#D0D5DD] rounded-lg text-xs" />
        <ErrorBanner error={error} />
        <div className="flex justify-end gap-2">
          <button onClick={onCancel} className="px-3 h-9 rounded-lg border border-[#D0D5DD] text-xs font-semibold">Cancel</button>
          <button onClick={submit} disabled={busy || note.trim().length < 5 || (needsDoc && !doc.trim())} className="px-3 h-9 rounded-lg bg-[#14706B] text-white text-xs font-semibold disabled:opacity-40">{busy ? 'Saving…' : 'Close item'}</button>
        </div>
      </div>
    </div>
  );
}
