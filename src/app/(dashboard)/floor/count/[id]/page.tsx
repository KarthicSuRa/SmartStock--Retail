'use client';

// /src/app/(dashboard)/floor/count/[id]/page.tsx
// SmartStock — One-handed blind count for a CYCLE_COUNT workflow task.
//
// The counter is not shown SmartStock's or SAP's quantity. On submit the
// difference is computed against SmartStock's current figure; a matching
// count closes the case, a difference goes to a manager in the Actions inbox.

import React, { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import { useToast } from '@/hooks/useToast';
import { useStoreContext } from '@/hooks/useStoreContext';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { EmptyState } from '@/components/ui/EmptyState';
import { UXTelemetry } from '@/lib/telemetry';
import { submitCount, type CountTaskRow } from '@/lib/operations';
import { Plus, Minus, ArrowLeft } from 'lucide-react';

const OUTCOMES = [
  { id: 'COUNTED', label: 'Counted all locations for this item' },
  { id: 'DAMAGED_FOUND', label: 'Found damaged units (moved to quarantine, not counted)' },
  { id: 'PARTIAL', label: 'Could not reach every location (a full recount will be needed)' },
] as const;

export default function CountExecutionPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const { toast } = useToast();
  const { tenantId, userId } = useStoreContext();
  const [task, setTask] = useState<CountTaskRow | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [count, setCount] = useState(0);
  const [outcome, setOutcome] = useState<string>('COUNTED');
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!params?.id) return;
    supabase
      .from('workflow_tasks')
      .select('id, tenant_id, operational_case_id, task_type, status, location_id, task_data, due_at, created_at')
      .eq('id', params.id)
      .maybeSingle()
      .then(({ data, error }) => {
        if (error) setLoadError(error.message);
        else if (!data) setLoadError('Task not found, or it belongs to another store.');
        setTask((data as CountTaskRow) ?? null);
        setLoading(false);
      });
  }, [params?.id, tenantId]);

  const handleSubmit = async () => {
    if (!task) return;
    setIsSubmitting(true);
    const { error, needsApproval, delta } = await submitCount(task, count, outcome, userId);
    setIsSubmitting(false);
    if (error) {
      toast({ type: 'error', title: 'Count not saved', description: error });
      return;
    }
    UXTelemetry.track('count_completed', { sku: task.task_data?.sku, caseId: task.operational_case_id ?? undefined, metadata: { count, outcome } });
    toast({
      type: 'success',
      title: `Count recorded (${count} units)`,
      description: outcome === 'PARTIAL'
        ? 'Saved as a partial count. Nothing is adjusted; the whole store needs counting again.'
        : needsApproval
          ? 'The difference has been sent to your manager for approval.'
          : delta === 0
            ? 'The count matched SmartStock. No adjustment needed.'
            : 'The count was recorded.',
    });
    router.push('/floor');
  };

  const open = task && ['OPEN', 'ASSIGNED', 'IN_PROGRESS'].includes(task.status);
  const d = task?.task_data ?? {};

  return (
    <div className="space-y-5 max-w-md mx-auto">
      <Link href="/floor" className="inline-flex items-center gap-1.5 text-xs text-[#667085] hover:text-[#101828]">
        <ArrowLeft className="w-3.5 h-3.5" />
        <span>Back to Task List</span>
      </Link>

      {loading ? (
        <p className="text-xs text-[#667085] py-6 text-center">Loading task…</p>
      ) : loadError || !task ? (
        <EmptyState title="Task unavailable" description={loadError ?? 'Task not found.'} />
      ) : !open ? (
        <EmptyState title="This task is already done" description={`Status: ${task.status.replace(/_/g, ' ').toLowerCase()}.`} isSuccess />
      ) : (
        <>
          <div className="op-card p-4 bg-white border border-[#E4E7EC] rounded-[8px] space-y-1">
            <div className="flex items-center gap-2">
              <Badge status="degraded" size="sm">Blind count</Badge>
              {d.sku && <span className="font-mono text-xs text-[#667085]">{d.sku}</span>}
            </div>
            <h1 className="text-base font-bold text-[#101828]">{d.product_name ?? d.sku ?? 'Item'}</h1>
            {d.reason && <p className="text-xs text-[#475467]">{d.reason}</p>}
          </div>

          <div className="op-card p-4 bg-white border border-[#E4E7EC] rounded-[8px] space-y-1">
            <p className="text-xs font-semibold text-[#101828]">Count every unit in the store.</p>
            <p className="text-xs text-[#475467]">
              Include units on the shelf, in the back room and on displays. This count replaces the figure for the whole store, not for one location.
              If you cannot reach every location, choose &quot;Could not reach every location&quot; below.
            </p>
          </div>

          <div className="op-card p-5 bg-white border border-[#E4E7EC] rounded-[8px] space-y-4 text-center">
            <span className="text-xs font-semibold uppercase text-[#667085] block">Units counted in the whole store (shelf, back room, displays)</span>
            <div className="flex items-center justify-center gap-4">
              <button
                onClick={() => setCount((c) => Math.max(0, c - 1))}
                aria-label="Decrease"
                className="w-14 h-14 rounded-[8px] bg-[#F2F4F7] active:bg-[#EAECF0] text-[#101828] flex items-center justify-center border border-[#D0D5DD]"
              >
                <Minus className="w-6 h-6" />
              </button>
              <input
                type="number"
                inputMode="numeric"
                min={0}
                value={count}
                onChange={(e) => setCount(Math.max(0, Math.floor(Number(e.target.value) || 0)))}
                className="w-24 text-4xl font-extrabold font-mono text-[#101828] text-center border-b border-[#D0D5DD] focus:outline-none"
                aria-label="Units counted"
              />
              <button
                onClick={() => setCount((c) => c + 1)}
                aria-label="Increase"
                className="w-14 h-14 rounded-[8px] bg-[#F2F4F7] active:bg-[#EAECF0] text-[#101828] flex items-center justify-center border border-[#D0D5DD]"
              >
                <Plus className="w-6 h-6" />
              </button>
            </div>
          </div>

          <div className="op-card p-4 bg-white border border-[#E4E7EC] rounded-[8px] space-y-3">
            <span className="text-xs font-semibold uppercase text-[#667085] block">How did the count go?</span>
            <div className="space-y-2 text-xs">
              {OUTCOMES.map((opt) => (
                <label
                  key={opt.id}
                  className={`p-3 rounded-[6px] border flex items-center gap-3 cursor-pointer transition-colors ${
                    outcome === opt.id
                      ? 'border-[#14706B] bg-[#E8F4F3]/40 font-semibold text-[#101828]'
                      : 'border-[#E4E7EC] hover:bg-[#F9FAFB] text-[#475467]'
                  }`}
                >
                  <input
                    type="radio"
                    name="count-outcome"
                    checked={outcome === opt.id}
                    onChange={() => setOutcome(opt.id)}
                    className="text-[#14706B] focus:ring-0"
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
          </div>

          <Button
            variant="primary"
            size="lg"
            isLoading={isSubmitting}
            onClick={handleSubmit}
            className="w-full h-12 text-sm font-semibold shadow-xs"
          >
            Submit count
          </Button>
        </>
      )}
    </div>
  );
}
