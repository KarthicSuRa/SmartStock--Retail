'use client';

// /src/app/(dashboard)/floor/page.tsx
// SmartStock — Floor staff task list (live workflow_tasks for the active store).

import React, { useEffect, useState } from 'react';
import { useI18n, LANGUAGES, type LangCode } from '@/lib/i18n';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { useFloorTasks } from '@/hooks/useFloorTasks';
import { FloorStoreTasks } from '@/components/domain/FloorStoreTasks';
import { useStoreContext } from '@/hooks/useStoreContext';
import { formatDueIn } from '@/lib/operations';
import { ArrowRight, RefreshCw } from 'lucide-react';

const TASK_TITLE: Record<string, string> = {
  CYCLE_COUNT: 'Count',
  VERIFY_INVENTORY: 'Verify stock of',
  RESTOCK: 'Restock',
};

export default function FloorTasksPage() {
  const { tenantId, activeStoreId, availableStores } = useStoreContext();
  const { lang, setLang } = useI18n();
  const { tasks, loading, error, refresh } = useFloorTasks();
  const [firstName, setFirstName] = useState<string | null>(null);

  useEffect(() => {
    supabase.auth.getUser().then(({ data }) => {
      const name = (data?.user?.user_metadata?.full_name as string | undefined) ?? data?.user?.email ?? null;
      setFirstName(name ? name.split(/[ @]/)[0] : null);
    });
  }, []);

  const storeName = availableStores.find((s) => s.store_id === activeStoreId)?.store_name ?? null;
  const now = Date.now();

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between pb-2 border-b border-[#E4E7EC]">
        <div>
          <h1 className="text-lg font-bold text-[#101828]">{firstName ? `Hello, ${firstName}` : 'Your tasks'}</h1>
          <p className="text-xs text-[#667085]">
            <strong className="text-[#101828] font-semibold">{tasks.length} urgent stock check{tasks.length === 1 ? '' : 's'}</strong>
            {storeName ? ` at ${storeName}` : ''}
          </p>
        </div>
        <Button variant="ghost" size="sm" onClick={refresh} leftIcon={<RefreshCw className="w-3.5 h-3.5" />}>
          Refresh
        </Button>
      </div>

      <select value={lang} onChange={(e) => setLang(e.target.value as LangCode)} aria-label="Language"
        className="text-xs border border-[#D0D5DD] rounded-[6px] px-2 py-1.5 bg-white">
        {LANGUAGES.map((l) => <option key={l.code} value={l.code}>{l.native}</option>)}
      </select>

      {tenantId && (
        <div className="grid grid-cols-2 gap-2 text-xs font-semibold">
          <Link href="/floor/scan" className="bg-[#FFFAEB] border border-[#FEDF89] rounded-[8px] p-3 text-center">Report an empty shelf</Link>
          <Link href="/floor/receive" className="bg-white border border-[#E4E7EC] rounded-[8px] p-3 text-center">Receive a delivery</Link>
          <Link href="/floor/count" className="bg-white border border-[#E4E7EC] rounded-[8px] p-3 text-center">Daily count list</Link>
          <Link href="/floor/damage" className="bg-white border border-[#E4E7EC] rounded-[8px] p-3 text-center">Write off damaged stock</Link>
        </div>
      )}

      {tenantId && <FloorStoreTasks />}

      <div className="space-y-3">
        {tenantId && tasks.length > 0 && <h2 className="text-xs font-semibold text-[#667085]">Stock checks</h2>}
        {!tenantId ? (
          <EmptyState
            title="Your account is not assigned to a store yet"
            description="Ask your manager to assign your tenant, role and store, then sign out and back in."
          />
        ) : loading ? (
          <p className="text-xs text-[#667085] py-6 text-center">Loading tasks…</p>
        ) : error ? (
          <EmptyState title="Could not load tasks" description={error} actionLabel="Try again" onAction={refresh} />
        ) : tasks.length === 0 ? (
          <EmptyState title="No urgent stock checks" description="Count and verification tasks appear here as soon as they are raised." isSuccess />
        ) : (
          tasks.map((task) => {
            const due = formatDueIn(task.due_at, now);
            const overdue = due?.startsWith('overdue');
            const d = task.task_data ?? {};
            const isCount = task.task_type === 'CYCLE_COUNT' || task.task_type === 'VERIFY_INVENTORY';
            return (
              <div key={task.id} className="op-card p-4 bg-white border border-[#E4E7EC] rounded-[8px] space-y-3 shadow-2xs">
                <div className="space-y-0.5">
                  <div className="flex items-center gap-1.5">
                    <Badge status={overdue ? 'critical' : 'warning'} size="sm">
                      {overdue ? 'OVERDUE' : due ? `DUE IN ${due.toUpperCase()}` : 'OPEN'}
                    </Badge>
                    {d.sku && <span className="font-mono text-2xs text-[#667085]">{d.sku}</span>}
                  </div>
                  <h3 className="text-sm font-semibold text-[#101828]">
                    {TASK_TITLE[task.task_type] ?? task.task_type.replace(/_/g, ' ').toLowerCase()} {d.product_name ?? d.sku ?? ''}
                  </h3>
                </div>
                {d.reason && (
                  <p className="text-xs text-[#475467] bg-[#F9FAFB] p-2.5 rounded-[6px] border border-[#EAECF0]">{d.reason}</p>
                )}
                {isCount ? (
                  <Link href={`/floor/count/${task.id}`} className="block">
                    <Button variant="primary" size="md" className="w-full h-11 text-xs font-semibold" rightIcon={<ArrowRight className="w-4 h-4" />}>
                      Start count
                    </Button>
                  </Link>
                ) : (
                  <p className="text-2xs text-[#667085]">Completed from the Actions inbox on the desktop.</p>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
