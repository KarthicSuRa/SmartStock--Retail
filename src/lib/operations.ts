// /src/lib/operations.ts
// Client-side operations shared by the Actions inbox and the Reconciliation
// console. Every call runs as the signed-in user, so row-level security
// limits it to the user's own tenant.

import { supabase } from '@/lib/supabase';

export const OPEN_CASE_STATUSES = ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_APPROVAL'] as const;

export const MANAGER_ROLES = new Set([
  'store_manager', 'district_manager', 'regional_manager',
  'tenant_admin', 'integration_admin', 'system_admin', 'admin',
]);

/**
 * Invokes an Edge Function and returns the server's own error message on
 * failure (supabase-js otherwise reports only "non-2xx status code").
 */
export async function invokeFunction<T = any>(
  name: string,
  body: Record<string, unknown>,
): Promise<{ data: T | null; error: string | null }> {
  const { data, error } = await supabase.functions.invoke(name, { body });
  if (!error) return { data: data as T, error: null };
  let message = error.message;
  const ctx = (error as { context?: Response }).context;
  if (ctx && typeof ctx.json === 'function') {
    try {
      const payload = await ctx.json();
      message = payload?.error ?? payload?.message ?? message;
    } catch {
      /* keep the generic message */
    }
  }
  return { data: null, error: message };
}

export interface CountTaskInput {
  tenantId: string;
  caseId: string | null;
  locationId: string;
  materialId: string | null;
  sku: string;
  productName?: string | null;
  reason: string;
  expectedQty?: number | null;
  sapQty?: number | null;
  /** Hours until the count is due. */
  dueInHours?: number;
}

/**
 * Creates a cycle-count task for floor staff, linked to the case when there is
 * one, and moves an OPEN case to IN_PROGRESS. Returns the task id. Refuses to
 * create a second open count task for the same case.
 */
export async function createCountTask(input: CountTaskInput): Promise<{ taskId: string | null; error: string | null; existing?: boolean }> {
  if (input.caseId) {
    const { data: existing, error: existingErr } = await supabase
      .from('workflow_tasks')
      .select('id')
      .eq('operational_case_id', input.caseId)
      .eq('task_type', 'CYCLE_COUNT')
      .in('status', ['OPEN', 'ASSIGNED', 'IN_PROGRESS'])
      .limit(1)
      .maybeSingle();
    if (existingErr) return { taskId: null, error: existingErr.message };
    if (existing) return { taskId: existing.id, error: null, existing: true };
  }

  const dueAt = new Date(Date.now() + (input.dueInHours ?? 24) * 3600_000).toISOString();
  const { data, error } = await supabase
    .from('workflow_tasks')
    .insert({
      tenant_id: input.tenantId,
      operational_case_id: input.caseId,
      task_type: 'CYCLE_COUNT',
      status: 'OPEN',
      location_id: input.locationId,
      assigned_role: 'floor_staff',
      requires_approval: true,
      approval_role: 'store_manager',
      due_at: dueAt,
      task_data: {
        sku: input.sku,
        material_id: input.materialId,
        product_name: input.productName ?? null,
        reason: input.reason,
        expected_qty: input.expectedQty ?? null,
        sap_qty: input.sapQty ?? null,
        // Blind count: the counter is not shown the expected quantity.
        blind_count: true,
      },
    })
    .select('id')
    .single();
  if (error) return { taskId: null, error: error.message };

  if (input.caseId) {
    await supabase
      .from('operational_cases')
      .update({ status: 'IN_PROGRESS', updated_at: new Date().toISOString() })
      .eq('id', input.caseId)
      .eq('status', 'OPEN');
  }
  return { taskId: data.id, error: null };
}

/** Assigns an open case to a user (and marks it ASSIGNED if it was OPEN). */
export async function assignCase(caseId: string, userId: string, currentStatus: string) {
  const { error } = await supabase
    .from('operational_cases')
    .update({
      assigned_user: userId,
      status: currentStatus === 'OPEN' ? 'ASSIGNED' : currentStatus,
      updated_at: new Date().toISOString(),
    })
    .eq('id', caseId);
  return { error: error?.message ?? null };
}

/**
 * Closes a case without an inventory change: RESOLVED (handled outside
 * SmartStock) or CANCELLED (not a real exception). The note and the user are
 * recorded in `resolution`.
 */
export async function closeCase(
  caseId: string,
  outcome: 'RESOLVED' | 'CANCELLED',
  userId: string | null,
  note: string,
) {
  const now = new Date().toISOString();
  const { error } = await supabase
    .from('operational_cases')
    .update({
      status: outcome,
      resolved_at: now,
      updated_at: now,
      resolution: { closed_by: userId, outcome, note, closed_at: now, inventory_adjusted: false },
    })
    .eq('id', caseId);
  return { error: error?.message ?? null };
}

/** "2h 18m", "3d 4h", or "overdue 5h"; null when there is no due date. */
export function formatDueIn(dueAt: string | null | undefined, now = Date.now()): string | null {
  if (!dueAt) return null;
  const ms = new Date(dueAt).getTime() - now;
  const abs = Math.abs(ms);
  const mins = Math.floor(abs / 60_000);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const rem = mins % 60;
  const text = days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${rem}m` : `${rem}m`;
  return ms < 0 ? `overdue ${text}` : text;
}

export function formatAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const secs = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (secs < 60) return `${secs}s ago`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

export interface CountTaskRow {
  id: string;
  tenant_id: string;
  operational_case_id: string | null;
  task_type: string;
  status: string;
  location_id: string;
  task_data: Record<string, any>;
  due_at: string | null;
  created_at: string;
}

/**
 * Records a floor count for a CYCLE_COUNT task.
 * - Count equals SmartStock's figure: task and case are resolved, nothing changes.
 * - Otherwise: task and case go to AWAITING_APPROVAL with the signed difference
 *   (counted − SmartStock) for a manager to approve in the Actions inbox.
 */
export async function submitCount(
  task: CountTaskRow,
  countedQty: number,
  outcome: string,
  userId: string | null,
): Promise<{ error: string | null; delta: number | null; needsApproval: boolean }> {
  const materialId = task.task_data?.material_id ?? null;
  let expected: number | null = null;
  if (materialId) {
    const { data: pos, error } = await supabase
      .from('inventory_position')
      .select('estimated_on_hand')
      .eq('location_id', task.location_id)
      .eq('material_id', materialId)
      .maybeSingle();
    if (error) return { error: error.message, delta: null, needsApproval: false };
    expected = pos ? Number(pos.estimated_on_hand) : 0;
  }
  const delta = expected == null ? null : Math.round((countedQty - expected) * 10000) / 10000;
  const now = new Date().toISOString();
  const matched = delta === 0;
  // A partial count did not cover the whole store, so it cannot replace the
  // store's figure (and must never be posted to SAP). It is recorded, and the
  // case stays open for a full recount.
  const partial = outcome === 'PARTIAL';
  const needsApproval = !partial && Boolean(task.operational_case_id) && delta != null && !matched;

  const { data: updated, error: taskErr } = await supabase
    .from('workflow_tasks')
    .update({
      status: needsApproval ? 'AWAITING_APPROVAL' : 'RESOLVED',
      resolved_at: needsApproval ? null : now,
      updated_at: now,
      worker_result: {
        counted_qty: countedQty,
        expected_at_count: expected,
        difference: delta,
        outcome,
        counted_by: userId,
        counted_at: now,
      },
    })
    .eq('id', task.id)
    .in('status', ['OPEN', 'ASSIGNED', 'IN_PROGRESS'])
    .select('id');
  if (taskErr) return { error: taskErr.message, delta, needsApproval };
  if (!updated || updated.length === 0) {
    return { error: 'This task was already completed or cancelled.', delta, needsApproval };
  }

  if (task.operational_case_id) {
    const { data: opCase } = await supabase
      .from('operational_cases')
      .select('recommended_action')
      .eq('id', task.operational_case_id)
      .maybeSingle();
    const ra = (opCase?.recommended_action ?? {}) as Record<string, any>;
    const { error: caseErr } = await supabase
      .from('operational_cases')
      .update(
        partial
          ? {
              status: 'OPEN',
              updated_at: now,
              recommended_action: {
                ...ra,
                action: 'RECOUNT_REQUIRED',
                reason: `A partial count found ${countedQty} (not every location was reached). Count the whole store again before anything is adjusted.`,
                partial_count: { counted_qty: countedQty, expected_at_count: expected, counted_by: userId, counted_at: now, count_task_id: task.id },
              },
            }
          : needsApproval
          ? {
              status: 'AWAITING_APPROVAL',
              updated_at: now,
              recommended_action: {
                ...ra,
                action: 'APPROVE_COUNT_ADJUSTMENT',
                reason: `Floor count found ${countedQty}; SmartStock expected ${expected}. Approve to adjust by ${delta! > 0 ? '+' : ''}${delta}.`,
                counted_qty: countedQty,
                expected_at_count: expected,
                // Applied by count-approval-handler on approval.
                variance_delta: delta,
                count_task_id: task.id,
                counted_at: now,
              },
            }
          : {
              status: 'RESOLVED',
              resolved_at: now,
              updated_at: now,
              resolution: {
                outcome: matched ? 'COUNT_MATCHED' : 'COUNT_RECORDED',
                counted_qty: countedQty,
                expected_at_count: expected,
                counted_by: userId,
                inventory_adjusted: false,
              },
            },
      )
      .eq('id', task.operational_case_id);
    if (caseErr) return { error: caseErr.message, delta, needsApproval };
  }
  return { error: null, delta, needsApproval };
}
