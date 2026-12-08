'use client';

// /src/app/(desktop)/tasks/page.tsx
// Store tasks and team messages for the active store, live. Tasks come from
// managers, replenishment (transfers, shelf refills), shelf checks and
// repeating templates; staff start and finish them and tick checklists.

import React, { useEffect, useMemo, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useToast } from '@/hooks/useToast';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { PageHeader, ErrorBanner, Card, NoStore, Loading, Stat } from '@/components/ui/Live';
import { useLive, fetchStorePlant, humanize } from '@/lib/live';
import { formatAgo, MANAGER_ROLES } from '@/lib/operations';
import {
  fetchTasks, fetchDirectory, spawnRecurring, createTask, setTaskStatus, assignTask, toggleChecklist,
  fetchMessages, postMessage, acknowledgeMessage, setPinned,
  StoreTask, StoreMessage, Person, TaskType, TaskPriority, Recurrence, TaskStatus,
  TASK_TYPES, TASK_TYPE_LABEL, SOURCE_LABEL,
} from '@/lib/tasks';
import { Plus, RefreshCw, Pin, Check } from 'lucide-react';

const today = () => new Date().toLocaleDateString('en-CA');
const COLUMNS: { key: TaskStatus; label: string }[] = [
  { key: 'open', label: 'To do' }, { key: 'in_progress', label: 'In progress' }, { key: 'done', label: 'Done' },
];
const PRIORITY_BADGE: Record<string, 'critical' | 'warning' | 'neutral'> = { high: 'critical', medium: 'warning', low: 'neutral' };

interface Data { plant: string | null; tasks: StoreTask[]; messages: StoreMessage[]; people: Person[] }

export default function TasksPage() {
  const { tenantId, activeStoreId, activeStoreName, userId, verifiedRole } = useStoreContext();
  const { toast } = useToast();
  const isManager = MANAGER_ROLES.has(verifiedRole ?? '');
  const [date, setDate] = useState(today());
  const [onlyMine, setOnlyMine] = useState(false);
  const [type, setType] = useState<'all' | TaskType>('all');
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [draft, setDraft] = useState({ title: '', type: 'cleaning' as TaskType, priority: 'medium' as TaskPriority, recurrence: 'once' as Recurrence, due: '', location: '', sku: '', assignee: '', checklist: '' });
  const [msg, setMsg] = useState<{ kind: StoreMessage['kind']; body: string; pinned: boolean }>({ kind: 'message', body: '', pinned: false });
  const enabled = Boolean(tenantId && activeStoreId);

  const { data, loading, error, refresh } = useLive<Data>(async () => {
    const plant = await fetchStorePlant(activeStoreId!);
    if (!plant) return { plant: null, tasks: [], messages: [], people: [] };
    if (date === today()) await spawnRecurring();
    const [tasks, messages, people] = await Promise.all([fetchTasks(plant, date, date), fetchMessages(plant), fetchDirectory()]);
    return { plant, tasks, messages, people };
  }, [activeStoreId, date], { plant: null, tasks: [], messages: [], people: [] }, enabled);

  useEffect(() => {
    if (!data.plant) return;
    const filter = `plant_code=eq.${data.plant}`;
    const ch = supabase.channel(`tasks-${data.plant}-${Math.random().toString(36).slice(2, 8)}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'store_tasks', filter }, refresh)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'store_messages', filter }, refresh)
      .subscribe();
    return () => { supabase.removeChannel(ch); };
  }, [data.plant, refresh]);

  const people = useMemo(() => new Map(data.people.map((p) => [p.user_id, p])), [data.people]);
  const name = (id: string | null) => (id ? people.get(id)?.display_name ?? 'Former colleague' : null);
  const storePeople = data.people.filter((p) => !p.store_ids.length || p.store_ids.includes(activeStoreId ?? ''));

  const visible = data.tasks.filter((t) => (type === 'all' || t.task_type === type) && (!onlyMine || t.assignee_id === userId));

  if (!tenantId) return <NoStore />;

  const run = async (key: string, fn: () => Promise<void>, ok?: string) => {
    setBusy(key);
    try { await fn(); if (ok) toast({ type: 'success', title: ok }); refresh(); }
    catch (e) { toast({ type: 'error', title: 'Not saved', description: (e as Error).message }); }
    finally { setBusy(null); }
  };

  const overdue = (t: StoreTask) => t.status !== 'done' && date === today() && t.due_time != null && t.due_time.slice(0, 5) < new Date().toTimeString().slice(0, 5);
  const done = data.tasks.filter((t) => t.status === 'done').length;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Store tasks"
        subtitle={`${activeStoreName ?? ''}${data.plant ? ` · plant ${data.plant}` : ''}`}
        actions={
          <>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value || today())} className="text-xs border border-[#D0D5DD] rounded-[6px] px-2 py-1.5" aria-label="Day" />
            <Button variant="ghost" size="sm" onClick={refresh} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>Refresh</Button>
            <Button size="sm" onClick={() => setAdding((a) => !a)} leftIcon={<Plus className="w-3.5 h-3.5" />} disabled={!data.plant}>New task</Button>
          </>
        }
      />
      <ErrorBanner error={error} onRetry={refresh} />
      {!loading && enabled && !data.plant && (
        <p className="text-xs text-[#B54708]">This store has no SAP plant code. Tasks and messages are kept per plant; set it under Admin → Stores.</p>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Stat label="Tasks" value={data.tasks.length} />
        <Stat label="Done" value={data.tasks.length ? `${done}/${data.tasks.length}` : '—'} tone={data.tasks.length && done === data.tasks.length ? 'good' : 'neutral'} />
        <Stat label="Overdue" value={data.tasks.filter(overdue).length} tone={data.tasks.some(overdue) ? 'critical' : 'good'} />
        <Stat label="Unassigned" value={data.tasks.filter((t) => !t.assignee_id && t.status !== 'done').length} />
      </div>

      {adding && data.plant && (
        <Card title="New task">
          <form
            className="grid grid-cols-1 md:grid-cols-4 gap-2 text-xs"
            onSubmit={(e) => {
              e.preventDefault();
              if (draft.title.trim().length < 3) { toast({ type: 'warning', title: 'Give the task a title' }); return; }
              run('create', () => createTask({
                tenantId, plant: data.plant!, title: draft.title.trim(), type: draft.type, priority: draft.priority,
                recurrence: draft.recurrence, date, dueTime: draft.due || null, location: draft.location, sku: draft.sku,
                assigneeId: draft.assignee || null, createdBy: userId, checklist: draft.checklist.split('\n'),
              }).then(() => { setAdding(false); setDraft((d) => ({ ...d, title: '', location: '', sku: '', checklist: '' })); }), 'Task created');
            }}
          >
            <input className="md:col-span-2 border border-[#D0D5DD] rounded-[6px] px-2 py-1.5" placeholder="Title" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} />
            <select className="border border-[#D0D5DD] rounded-[6px] px-2 py-1.5" value={draft.type} onChange={(e) => setDraft({ ...draft, type: e.target.value as TaskType })}>
              {TASK_TYPES.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
            </select>
            <select className="border border-[#D0D5DD] rounded-[6px] px-2 py-1.5" value={draft.assignee} onChange={(e) => setDraft({ ...draft, assignee: e.target.value })}>
              <option value="">Unassigned</option>
              {storePeople.map((p) => <option key={p.user_id} value={p.user_id}>{p.display_name}</option>)}
            </select>
            <select className="border border-[#D0D5DD] rounded-[6px] px-2 py-1.5" value={draft.priority} onChange={(e) => setDraft({ ...draft, priority: e.target.value as TaskPriority })}>
              <option value="high">High priority</option><option value="medium">Medium priority</option><option value="low">Low priority</option>
            </select>
            <select className="border border-[#D0D5DD] rounded-[6px] px-2 py-1.5" value={draft.recurrence} onChange={(e) => setDraft({ ...draft, recurrence: e.target.value as Recurrence })}>
              <option value="once">Once</option><option value="daily">Every day</option><option value="weekly">Every week</option>
            </select>
            <input type="time" className="border border-[#D0D5DD] rounded-[6px] px-2 py-1.5" value={draft.due} onChange={(e) => setDraft({ ...draft, due: e.target.value })} aria-label="Due time" />
            <input className="border border-[#D0D5DD] rounded-[6px] px-2 py-1.5" placeholder="Location (optional)" value={draft.location} onChange={(e) => setDraft({ ...draft, location: e.target.value })} />
            <textarea className="md:col-span-3 border border-[#D0D5DD] rounded-[6px] px-2 py-1.5" rows={2} placeholder="Checklist, one step per line (optional)" value={draft.checklist} onChange={(e) => setDraft({ ...draft, checklist: e.target.value })} />
            <div className="flex gap-2 items-start">
              <Button size="sm" type="submit" isLoading={busy === 'create'}>Create</Button>
              <Button size="sm" variant="ghost" type="button" onClick={() => setAdding(false)}>Cancel</Button>
            </div>
          </form>
        </Card>
      )}

      <div className="flex flex-wrap gap-2 items-center text-xs">
        <select value={type} onChange={(e) => setType(e.target.value as 'all' | TaskType)} className="border border-[#D0D5DD] rounded-[6px] px-2 py-1.5" aria-label="Task type">
          <option value="all">All types</option>
          {TASK_TYPES.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
        </select>
        <label className="flex items-center gap-1"><input type="checkbox" checked={onlyMine} onChange={(e) => setOnlyMine(e.target.checked)} /> Only mine</label>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-4 gap-4">
        <div className="xl:col-span-3 grid grid-cols-1 md:grid-cols-3 gap-3">
          {COLUMNS.map((col) => {
            const list = visible.filter((t) => t.status === col.key);
            return (
              <div key={col.key} className="bg-[#F9FAFB] border border-[#EAECF0] rounded-[8px] p-2 space-y-2 min-h-[120px]">
                <h3 className="text-[11px] font-semibold uppercase text-[#667085] px-1">{col.label} ({list.length})</h3>
                {loading && !data.tasks.length ? <Loading /> : list.length === 0 ? (
                  <p className="text-[11px] text-[#98A2B3] px-1">Nothing here.</p>
                ) : list.map((t) => (
                  <div key={t.id} className="bg-white border border-[#E4E7EC] rounded-[6px] p-2.5 space-y-1.5 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <p className="font-semibold text-[#101828]">{t.title}</p>
                      <Badge status={PRIORITY_BADGE[t.priority] ?? 'neutral'} size="sm">{t.priority}</Badge>
                    </div>
                    <p className="text-[11px] text-[#667085]">
                      {TASK_TYPE_LABEL[t.task_type] ?? humanize(t.task_type)}
                      {t.due_time ? <span className={overdue(t) ? 'text-[#B42318] font-semibold' : ''}> · due {t.due_time.slice(0, 5)}</span> : ''}
                      {t.location ? ` · ${t.location}` : ''}
                      {t.recurrence !== 'once' ? ` · repeats ${t.recurrence}` : ''}
                    </p>
                    <p className="text-[11px] text-[#98A2B3]">From {SOURCE_LABEL[t.created_source] ?? humanize(t.created_source)}{t.created_by ? ` · ${name(t.created_by)}` : ''}</p>
                    {t.store_task_checklist?.length > 0 && (
                      <ul className="space-y-0.5">
                        {t.store_task_checklist.map((c) => (
                          <li key={c.position}>
                            <label className="flex items-center gap-1.5">
                              <input type="checkbox" checked={c.is_done} disabled={t.status === 'done' || Boolean(busy)}
                                onChange={() => run(`chk-${t.id}-${c.position}`, () => toggleChecklist(t.id, c, userId))} />
                              <span className={c.is_done ? 'line-through text-[#98A2B3]' : ''}>{c.text}</span>
                            </label>
                          </li>
                        ))}
                      </ul>
                    )}
                    <div className="flex items-center justify-between gap-2 pt-1">
                      {isManager && t.status !== 'done' ? (
                        <select value={t.assignee_id ?? ''} onChange={(e) => run(`as-${t.id}`, () => assignTask(t.id, e.target.value || null))}
                          className="text-[11px] border border-[#D0D5DD] rounded-[6px] px-1 py-0.5 max-w-[50%]" aria-label="Assignee">
                          <option value="">Unassigned</option>
                          {storePeople.map((p) => <option key={p.user_id} value={p.user_id}>{p.display_name}</option>)}
                        </select>
                      ) : (
                        <span className="text-[11px] text-[#475467]">
                          {t.status === 'done' ? `Done by ${name(t.completed_by) ?? '—'}${t.completed_at ? ` · ${formatAgo(t.completed_at)}` : ''}` : name(t.assignee_id) ?? 'Unassigned'}
                        </span>
                      )}
                      <span className="flex gap-1">
                        {t.status === 'open' && <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => run(`st-${t.id}`, () => setTaskStatus(t, 'in_progress', userId))}>Start</Button>}
                        {t.status !== 'done' && (
                          <Button size="sm" disabled={Boolean(busy) || t.store_task_checklist?.some((c) => !c.is_done)} title={t.store_task_checklist?.some((c) => !c.is_done) ? 'Finish the checklist first' : undefined}
                            onClick={() => run(`dn-${t.id}`, () => setTaskStatus(t, 'done', userId), 'Task done')}>
                            Done
                          </Button>
                        )}
                        {t.status === 'done' && <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => run(`re-${t.id}`, () => setTaskStatus(t, 'open', userId))}>Reopen</Button>}
                        {isManager && t.status !== 'done' && (
                          <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => run(`cx-${t.id}`, () => setTaskStatus(t, 'cancelled', userId), 'Task cancelled')}>Cancel</Button>
                        )}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            );
          })}
        </div>

        <Card title="Team messages">
          {data.plant && (
            <form className="space-y-1.5 mb-3" onSubmit={(e) => {
              e.preventDefault();
              if (!msg.body.trim()) return;
              run('msg', () => postMessage(tenantId, data.plant!, msg.kind, msg.body.trim(), msg.pinned, userId).then(() => setMsg({ kind: 'message', body: '', pinned: false })));
            }}>
              <textarea rows={2} value={msg.body} onChange={(e) => setMsg({ ...msg, body: e.target.value })} placeholder="Message to the store team"
                className="w-full text-xs border border-[#D0D5DD] rounded-[6px] p-2" />
              <div className="flex items-center gap-2 text-xs">
                <select value={msg.kind} onChange={(e) => setMsg({ ...msg, kind: e.target.value as StoreMessage['kind'] })} className="border border-[#D0D5DD] rounded-[6px] px-1 py-1" aria-label="Message kind">
                  <option value="message">Message</option><option value="shift_note">Shift note</option>
                  {isManager && <option value="announcement">Announcement</option>}
                </select>
                {isManager && <label className="flex items-center gap-1"><input type="checkbox" checked={msg.pinned} onChange={(e) => setMsg({ ...msg, pinned: e.target.checked })} /> Pin</label>}
                <Button size="sm" type="submit" isLoading={busy === 'msg'} disabled={!msg.body.trim()} className="ml-auto">Post</Button>
              </div>
            </form>
          )}
          {data.messages.length === 0 ? <p className="text-xs text-[#667085]">No messages in the last 14 days.</p> : (
            <ul className="space-y-2">
              {data.messages.map((m) => {
                const readByMe = m.store_message_receipts.some((r) => r.user_id === userId);
                return (
                  <li key={m.id} className={`text-xs rounded-[6px] p-2 border ${m.is_pinned ? 'border-[#FEC84B] bg-[#FFFAEB]' : 'border-[#EAECF0]'}`}>
                    <p className="text-[11px] text-[#667085] flex items-center gap-1">
                      {m.is_pinned && <Pin className="w-3 h-3" />}
                      <span className="font-semibold text-[#344054]">{name(m.author_id) ?? 'System'}</span> · {humanize(m.kind)} · {formatAgo(m.created_at)}
                    </p>
                    <p className="mt-1 whitespace-pre-wrap">{m.body}</p>
                    <div className="flex items-center justify-between mt-1.5 text-[11px]">
                      <span className="text-[#98A2B3]">Read by {m.store_message_receipts.length}</span>
                      <span className="flex gap-2">
                        {isManager && <button className="text-[#475467]" onClick={() => run(`pin-${m.id}`, () => setPinned(m.id, !m.is_pinned))}>{m.is_pinned ? 'Unpin' : 'Pin'}</button>}
                        {userId && !readByMe && m.author_id !== userId && (
                          <button className="font-semibold text-[#14706B] flex items-center gap-0.5" onClick={() => run(`ack-${m.id}`, () => acknowledgeMessage(m.id, userId))}><Check className="w-3 h-3" /> Got it</button>
                        )}
                      </span>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}
