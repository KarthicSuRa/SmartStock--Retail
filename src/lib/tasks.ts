'use client';

// /src/lib/tasks.ts
// Store tasks, checklists and team messages, live from store_tasks,
// store_task_checklist, store_messages and store_message_receipts. Everything
// is keyed by the store's SAP plant code and limited to the user's tenant by
// row-level security (0850).

import { supabase } from '@/lib/supabase';
import { must } from '@/lib/live';

export type TaskType = 'cleaning' | 'bin_movement' | 'replenish' | 'count' | 'receiving' | 'other';
export type TaskStatus = 'open' | 'in_progress' | 'done' | 'cancelled';
export type TaskPriority = 'high' | 'medium' | 'low';
export type Recurrence = 'once' | 'daily' | 'weekly';

export const TASK_TYPES: { key: TaskType; label: string }[] = [
  { key: 'cleaning', label: 'Cleaning' },
  { key: 'bin_movement', label: 'Bin movement' },
  { key: 'replenish', label: 'Replenish shelf' },
  { key: 'count', label: 'Count / check' },
  { key: 'receiving', label: 'Goods receiving' },
  { key: 'other', label: 'Other' },
];
export const TASK_TYPE_LABEL = Object.fromEntries(TASK_TYPES.map((t) => [t.key, t.label])) as Record<string, string>;

export const SOURCE_LABEL: Record<string, string> = {
  manual: 'Manager',
  replenishment: 'Replenishment',
  count_prioritizer: 'Count planning',
  sap_inbound: 'SAP inbound delivery',
  recurrence: 'Repeating task',
};

export interface ChecklistItem { position: number; text: string; is_done: boolean; done_by: string | null; done_at: string | null }

export interface StoreTask {
  id: string;
  plant_code: string;
  title: string;
  task_type: TaskType;
  priority: TaskPriority;
  status: TaskStatus;
  recurrence: Recurrence;
  task_date: string;
  due_time: string | null;
  location: string | null;
  sku: string | null;
  assignee_id: string | null;
  created_by: string | null;
  created_source: string;
  template_id: string | null;
  started_at: string | null;
  completed_at: string | null;
  completed_by: string | null;
  created_at: string;
  store_task_checklist: ChecklistItem[];
}

export interface Person { user_id: string; display_name: string; email: string; role: string | null; store_ids: string[] }

/** Colleagues in the user's tenant (from tenant_directory, 0850). */
export async function fetchDirectory(): Promise<Person[]> {
  const { data, error } = await supabase.rpc('tenant_directory');
  if (error) throw new Error(error.message);
  return ((data ?? []) as any[]).map((p) => ({ ...p, store_ids: Array.isArray(p.store_ids) ? p.store_ids : [] }));
}

/** Creates today's copies of repeating tasks if the nightly job has not yet. */
export async function spawnRecurring(): Promise<void> {
  await supabase.rpc('spawn_my_recurring_store_tasks');
}

export async function fetchTasks(plant: string, from: string, to: string): Promise<StoreTask[]> {
  const rows = must(await supabase
    .from('store_tasks')
    .select('*, store_task_checklist(position, text, is_done, done_by, done_at)')
    .eq('plant_code', plant)
    .gte('task_date', from).lte('task_date', to)
    .neq('status', 'cancelled')
    .order('task_date', { ascending: false })
    .order('due_time', { ascending: true, nullsFirst: false })
    .limit(1000)) as StoreTask[];
  rows.forEach((r) => r.store_task_checklist?.sort((a, b) => a.position - b.position));
  return rows;
}

export interface NewTask {
  tenantId: string;
  plant: string;
  title: string;
  type: TaskType;
  priority: TaskPriority;
  recurrence: Recurrence;
  date: string;
  dueTime: string | null;
  location: string | null;
  sku: string | null;
  assigneeId: string | null;
  createdBy: string | null;
  checklist: string[];
}

export async function createTask(t: NewTask): Promise<void> {
  const { data, error } = await supabase.from('store_tasks').insert({
    tenant_id: t.tenantId, plant_code: t.plant, title: t.title, task_type: t.type, priority: t.priority,
    recurrence: t.recurrence, task_date: t.date, due_time: t.dueTime || null, location: t.location || null,
    sku: t.sku || null, assignee_id: t.assigneeId || null, created_by: t.createdBy, created_source: 'manual',
  }).select('id').single();
  if (error) throw new Error(error.message);
  const items = t.checklist.map((s) => s.trim()).filter(Boolean);
  if (items.length) {
    const { error: e } = await supabase.from('store_task_checklist')
      .insert(items.map((text, i) => ({ task_id: data.id, position: i + 1, text })));
    if (e) throw new Error(e.message);
  }
}

export async function setTaskStatus(task: StoreTask, status: TaskStatus, userId: string | null): Promise<void> {
  const now = new Date().toISOString();
  const patch: Record<string, unknown> = { status };
  if (status === 'in_progress') patch.started_at = task.started_at ?? now;
  if (status === 'done') { patch.completed_at = now; patch.completed_by = userId; }
  if (status === 'open') { patch.completed_at = null; patch.completed_by = null; }
  const { error } = await supabase.from('store_tasks').update(patch).eq('id', task.id);
  if (error) throw new Error(error.message);
}

export async function assignTask(taskId: string, assigneeId: string | null): Promise<void> {
  const { error } = await supabase.from('store_tasks').update({ assignee_id: assigneeId }).eq('id', taskId);
  if (error) throw new Error(error.message);
}

export async function toggleChecklist(taskId: string, item: ChecklistItem, userId: string | null): Promise<void> {
  const done = !item.is_done;
  const { error } = await supabase.from('store_task_checklist')
    .update({ is_done: done, done_by: done ? userId : null, done_at: done ? new Date().toISOString() : null })
    .eq('task_id', taskId).eq('position', item.position);
  if (error) throw new Error(error.message);
}

export interface StoreMessage {
  id: string;
  plant_code: string;
  kind: 'announcement' | 'shift_note' | 'message';
  body: string;
  is_pinned: boolean;
  author_id: string | null;
  created_at: string;
  expires_at: string | null;
  store_message_receipts: { user_id: string; read_at: string }[];
}

export async function fetchMessages(plant: string, days = 14): Promise<StoreMessage[]> {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const now = new Date().toISOString();
  return must(await supabase
    .from('store_messages')
    .select('*, store_message_receipts(user_id, read_at)')
    .eq('plant_code', plant)
    .or(`created_at.gte.${since},is_pinned.eq.true`)
    .or(`expires_at.is.null,expires_at.gt.${now}`)
    .order('is_pinned', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(200)) as StoreMessage[];
}

export async function postMessage(tenantId: string, plant: string, kind: StoreMessage['kind'], body: string, pinned: boolean, authorId: string | null): Promise<void> {
  const { error } = await supabase.from('store_messages').insert({ tenant_id: tenantId, plant_code: plant, kind, body, is_pinned: pinned, author_id: authorId });
  if (error) throw new Error(error.message);
}

export async function acknowledgeMessage(messageId: string, userId: string): Promise<void> {
  const { error } = await supabase.from('store_message_receipts')
    .upsert({ message_id: messageId, user_id: userId, read_at: new Date().toISOString() }, { onConflict: 'message_id,user_id' });
  if (error) throw new Error(error.message);
}

export async function setPinned(messageId: string, pinned: boolean): Promise<void> {
  const { error } = await supabase.from('store_messages').update({ is_pinned: pinned }).eq('id', messageId);
  if (error) throw new Error(error.message);
}
