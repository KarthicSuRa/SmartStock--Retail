'use client';

// /src/components/domain/AutomationControls.tsx
// Administrator pauses for SmartStock's automatic behaviour, stored in
// automation_controls (0860) and checked by the engines:
//   auto_reorder           reorder-engine stages no requisitions automatically
//   auto_release_critical  critical requisitions wait for the batch instead of
//                          going to SAP immediately
//   sap_batch_execute      erp-batch-execute sends nothing to SAP
//   sap_post_count_differences  approved floor-count differences are not
//                          queued for SAP (0870); off unless switched on.
//                          Its limit_value holds differences worth more than
//                          the limit for an administrator (decision 1).
// Alerts and recommendations keep being produced while paused.

import React, { useState } from 'react';
import { Pause, Play, Power } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { ErrorBanner, Loading, ReasonDialog } from '@/components/ui/Live';
import { supabase } from '@/lib/supabase';
import { must, useLive } from '@/lib/live';
import { logActivity } from '@/lib/activity-log';
import { formatAgo } from '@/lib/operations';
import { useStoreContext } from '@/hooks/useStoreContext';

const ADMINS = new Set(['system_admin', 'tenant_admin', 'admin', 'integration_admin']);

export const CONTROLS: { key: string; title: string; running: string; paused: string; defaultPaused?: boolean; limitLabel?: string }[] = [
  {
    key: 'auto_reorder',
    title: 'Automatic ordering',
    running: 'Items set to auto-reorder get purchase requisitions staged automatically when they reach their reorder point.',
    paused: 'Reorder alerts are still raised, but no requisition is staged automatically; planners stage them by hand.',
  },
  {
    key: 'auto_release_critical',
    title: 'Immediate release of critical requisitions',
    running: 'Critical requisitions on items configured for it go to SAP straight away instead of waiting for the batch.',
    paused: 'Critical requisitions wait for the next batch like all others.',
  },
  {
    key: 'sap_batch_execute',
    title: 'Sending requisitions to SAP',
    running: 'Approved requisitions are sent to SAP by the scheduled batch and the "Send approved to SAP now" button.',
    paused: 'Nothing is sent to SAP. Approved requisitions wait and are sent once this is resumed.',
  },
  {
    key: 'sap_post_count_differences',
    title: 'Posting count differences to SAP',
    running: 'When a manager approves a floor count, the difference is posted to SAP as a physical inventory document (posting worker). Differences worth more than the limit are held for an administrator on Failed SAP Work.',
    paused: 'Approved counts correct SmartStock only; SAP is not changed. Counts approved while paused are not posted later. Turn on only after testing physical inventory posting in SAP.',
    defaultPaused: true,
    limitLabel: 'Hold differences worth more than',
  },
];

interface ControlRow { control_key: string; is_paused: boolean; reason: string | null; updated_by: string | null; updated_at: string; limit_value: number | null }

/** Parses the limit typed by an administrator: a finite number of at least 0, else null. */
export function parseLimit(text: string): number | null {
  const t = text.trim();
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function AutomationControls() {
  const { tenantId, verifiedRole } = useStoreContext();
  const canEdit = Boolean(verifiedRole && ADMINS.has(verifiedRole));
  const [pausing, setPausing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [limitDraft, setLimitDraft] = useState<string | null>(null);
  const [savingLimit, setSavingLimit] = useState(false);

  const rows = useLive(async () => must(await supabase.from('automation_controls').select('control_key, is_paused, reason, updated_by, updated_at, limit_value')) as ControlRow[],
    [], [] as ControlRow[], Boolean(tenantId));

  const set = async (key: string, paused: boolean, reason: string | null): Promise<string | null> => {
    if (!tenantId) return 'No tenant';
    const { data, error: e } = await supabase.from('automation_controls')
      .upsert({ tenant_id: tenantId, control_key: key, is_paused: paused, reason }, { onConflict: 'tenant_id,control_key' }).select('control_key');
    if (e) return e.message;
    if (!data?.length) return 'Only an administrator can change this.';
    const title = CONTROLS.find((c) => c.key === key)?.title ?? key;
    logActivity({ module: 'procurement', action: paused ? 'Automation paused' : 'Automation resumed', entity: title, status: paused ? 'warning' : 'success', message: reason ?? undefined });
    rows.refresh();
    return null;
  };

  // The upsert always carries is_paused, so saving a limit on a row that does
  // not exist yet keeps the control's default pause instead of resetting it.
  const saveLimit = async (key: string, paused: boolean, reason: string | null, value: number): Promise<string | null> => {
    if (!tenantId) return 'No tenant';
    const { data, error: e } = await supabase.from('automation_controls')
      .upsert({ tenant_id: tenantId, control_key: key, is_paused: paused, reason, limit_value: value }, { onConflict: 'tenant_id,control_key' }).select('control_key');
    if (e) return e.message;
    if (!data?.length) return 'Only an administrator can change this.';
    const title = CONTROLS.find((c) => c.key === key)?.title ?? key;
    logActivity({ module: 'procurement', action: 'Count difference limit changed', entity: title, status: 'success', message: `Differences worth more than ${value} are held for review` });
    setLimitDraft(null);
    rows.refresh();
    return null;
  };

  if (rows.loading && rows.data.length === 0) return <Loading />;

  return (
    <div className="op-card bg-white p-5 space-y-4">
      <div className="flex items-center gap-2">
        <Power className="w-4 h-4 text-[#14706B]" />
        <h2 className="text-sm font-bold text-[#101828]">Automation controls</h2>
      </div>
      <p className="text-xs text-[#475467]">Pause automatic actions during an SAP cutover, a data problem or an incident. The engines check these switches on every run.{canEdit ? '' : ' Only administrators can change them.'}</p>
      <ErrorBanner error={error ?? rows.error} onRetry={rows.refresh} />
      <div className="divide-y divide-[#EAECF0] border border-[#EAECF0] rounded-lg">
        {CONTROLS.map((c) => {
          const r = rows.data.find((x) => x.control_key === c.key);
          const paused = r ? Boolean(r.is_paused) : Boolean(c.defaultPaused);
          return (
            <div key={c.key} className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-[#101828]">{c.title}</span>
                  {paused ? <Badge status="warning" size="sm">Paused</Badge> : <Badge status="healthy" size="sm">Running</Badge>}
                </div>
                <p className="text-xs text-[#475467]">{paused ? c.paused : c.running}</p>
                {paused && r?.reason && <p className="text-[11px] text-[#B54708]">Reason: {r.reason} · {formatAgo(r.updated_at)}</p>}
                {c.limitLabel && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-[#344054]">
                    <span>{c.limitLabel}</span>
                    {canEdit ? (
                      <>
                        <input
                          type="number"
                          min={0}
                          step="any"
                          aria-label={c.limitLabel}
                          value={limitDraft ?? (r?.limit_value ?? '')}
                          onChange={(e) => setLimitDraft(e.target.value)}
                          className="w-28 h-8 px-2 border border-[#D0D5DD] rounded-lg text-xs font-mono"
                        />
                        <button
                          disabled={savingLimit || limitDraft === null || parseLimit(limitDraft) === null}
                          onClick={async () => {
                            const value = parseLimit(limitDraft ?? '');
                            if (value === null) return;
                            setSavingLimit(true);
                            const err = await saveLimit(c.key, paused, r?.reason ?? null, value);
                            setSavingLimit(false);
                            setError(err);
                          }}
                          className="inline-flex items-center px-3 h-8 rounded-lg border border-[#D0D5DD] text-xs font-semibold text-[#101828] disabled:opacity-40"
                        >
                          {savingLimit ? 'Saving…' : 'Save limit'}
                        </button>
                      </>
                    ) : (
                      <span className="font-mono font-semibold">{r?.limit_value ?? 'not set'}</span>
                    )}
                  </div>
                )}
              </div>
              {canEdit && (
                paused ? (
                  <button onClick={async () => setError(await set(c.key, false, null))} className="shrink-0 inline-flex items-center gap-1 px-3 h-8 rounded-lg border border-[#D0D5DD] text-xs font-semibold text-[#067647]"><Play className="w-3.5 h-3.5" /> Resume</button>
                ) : (
                  <button onClick={() => setPausing(c.key)} className="shrink-0 inline-flex items-center gap-1 px-3 h-8 rounded-lg border border-[#FDA29B] text-xs font-semibold text-[#B42318]"><Pause className="w-3.5 h-3.5" /> Pause</button>
                )
              )}
            </div>
          );
        })}
      </div>
      <ReasonDialog
        open={Boolean(pausing)}
        title={`Pause ${CONTROLS.find((c) => c.key === pausing)?.title.toLowerCase() ?? ''}`}
        description="Everyone sees why it is paused. Resume it when the problem is solved."
        label="Reason"
        confirmLabel="Pause"
        minLength={5}
        onCancel={() => setPausing(null)}
        onSubmit={async (reason) => {
          const err = await set(pausing!, true, reason);
          if (!err) setPausing(null);
          return err;
        }}
      />
    </div>
  );
}
