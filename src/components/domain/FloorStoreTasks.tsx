'use client';

// /src/components/domain/FloorStoreTasks.tsx
// Today's store tasks (mine and unassigned) and unread announcements on the
// floor phone. Same live tables as the desktop task board.

import React from 'react';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useToast } from '@/hooks/useToast';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { useLive, fetchStorePlant } from '@/lib/live';
import {
  fetchTasks, fetchMessages, spawnRecurring, setTaskStatus, toggleChecklist, acknowledgeMessage,
  StoreTask, StoreMessage, TASK_TYPE_LABEL,
} from '@/lib/tasks';

export function FloorStoreTasks() {
  const { tenantId, activeStoreId, userId } = useStoreContext();
  const { toast } = useToast();
  const { data, error, refresh } = useLive(async () => {
    const plant = await fetchStorePlant(activeStoreId!);
    if (!plant) return { tasks: [] as StoreTask[], messages: [] as StoreMessage[] };
    await spawnRecurring();
    const day = new Date().toLocaleDateString('en-CA');
    const [tasks, messages] = await Promise.all([fetchTasks(plant, day, day), fetchMessages(plant, 3)]);
    return {
      tasks: tasks.filter((t) => t.status !== 'done' && (!t.assignee_id || t.assignee_id === userId)),
      messages: messages.filter((m) => m.kind === 'announcement' && m.author_id !== userId && !m.store_message_receipts.some((r) => r.user_id === userId)),
    };
  }, [activeStoreId, userId], { tasks: [] as StoreTask[], messages: [] as StoreMessage[] }, Boolean(tenantId && activeStoreId && userId));

  const run = async (fn: () => Promise<void>, ok?: string) => {
    try { await fn(); if (ok) toast({ type: 'success', title: ok }); refresh(); }
    catch (e) { toast({ type: 'error', title: 'Not saved', description: (e as Error).message }); }
  };

  if (error) return <p className="text-xs text-[#B42318]">Store tasks could not load: {error}</p>;
  if (!data.tasks.length && !data.messages.length) return null;

  return (
    <div className="space-y-3">
      {data.messages.map((m) => (
        <div key={m.id} className="bg-[#FFFAEB] border border-[#FEC84B] rounded-[8px] p-3 text-xs space-y-1.5">
          <p className="font-semibold text-[#B54708]">Announcement</p>
          <p className="whitespace-pre-wrap">{m.body}</p>
          <Button size="sm" variant="secondary" onClick={() => run(() => acknowledgeMessage(m.id, userId!))}>Got it</Button>
        </div>
      ))}
      {data.tasks.length > 0 && <h2 className="text-xs font-semibold uppercase text-[#667085]">Store tasks today ({data.tasks.length})</h2>}
      {data.tasks.map((t) => {
        const open = t.store_task_checklist?.filter((c) => !c.is_done).length ?? 0;
        return (
          <div key={t.id} className="bg-white border border-[#E4E7EC] rounded-[8px] p-3 space-y-2 text-xs">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-sm font-semibold text-[#101828]">{t.title}</p>
                <p className="text-[11px] text-[#667085]">{TASK_TYPE_LABEL[t.task_type]}{t.due_time ? ` · due ${t.due_time.slice(0, 5)}` : ''}{t.location ? ` · ${t.location}` : ''}{!t.assignee_id ? ' · anyone' : ''}</p>
              </div>
              <Badge status={t.priority === 'high' ? 'critical' : t.priority === 'medium' ? 'warning' : 'neutral'} size="sm">{t.priority}</Badge>
            </div>
            {t.store_task_checklist?.map((c) => (
              <label key={c.position} className="flex items-center gap-2 py-0.5">
                <input type="checkbox" className="w-4 h-4" checked={c.is_done} onChange={() => run(() => toggleChecklist(t.id, c, userId))} />
                <span className={c.is_done ? 'line-through text-[#98A2B3]' : ''}>{c.text}</span>
              </label>
            ))}
            <div className="flex gap-2">
              {t.status === 'open' && <Button size="sm" variant="secondary" className="flex-1" onClick={() => run(() => setTaskStatus(t, 'in_progress', userId))}>Start</Button>}
              <Button size="sm" className="flex-1" disabled={open > 0} onClick={() => run(() => setTaskStatus(t, 'done', userId), 'Task done')}>
                {open > 0 ? `${open} step${open === 1 ? '' : 's'} left` : 'Done'}
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
