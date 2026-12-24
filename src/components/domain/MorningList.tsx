'use client';

// What a manager should look at first: empty shelves, stock about to expire,
// deliveries due and decisions waiting.

import React from 'react';
import Link from 'next/link';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useLive } from '@/lib/live';
import { fetchMorningList, type ExpiringBatch, type MorningList as Data } from '@/lib/store-day-data';

export function reductionText(b: ExpiringBatch): string {
  if (b.action === 'remove') return 'Expired: take it off the shelf';
  return `Reduce by ${b.percent}% (${b.excess} may not sell)`;
}

const EMPTY: Data = { emptyShelves: [], deliveries: [], countsToApprove: 0, ordersToApprove: 0, reductions: [] };

function Section({ title, href, items }: { title: string; href: string; items: string[] }) {
  return (
    <div className="space-y-1 min-w-0">
      <Link href={href} className="font-semibold text-[#101828] underline">{title} ({items.length})</Link>
      {items.length === 0 ? <p className="text-[#667085]">None.</p> : (
        <ul className="space-y-0.5 text-[#475467]">
          {items.slice(0, 4).map((t, i) => <li key={i} className="truncate">{t}</li>)}
          {items.length > 4 && <li className="text-[#667085]">and {items.length - 4} more</li>}
        </ul>
      )}
    </div>
  );
}

export function MorningList() {
  const { activeStoreId, tenantId } = useStoreContext();
  const list = useLive<Data>(() => fetchMorningList(activeStoreId!), [activeStoreId], EMPTY, Boolean(tenantId && activeStoreId));
  if (!activeStoreId) return null;
  const d = list.data;
  return (
    <section aria-label="Today in this store" className="bg-white border border-[#E4E7EC] rounded-[8px] p-4 text-xs space-y-3">
      <h2 className="text-sm font-semibold text-[#101828]">Today in this store</h2>
      {list.error ? <p className="text-[#B42318]">Could not load: {list.error}</p> : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <Section title="Empty shelves" href="/tasks" items={d.emptyShelves} />
          <Section title="Expiring stock" href="/fefo" items={d.reductions.map((b) => `${b.name}: ${reductionText(b)}`)} />
          <Section title="Deliveries due" href="/floor/receive" items={d.deliveries} />
          <div className="space-y-1">
            <p className="font-semibold text-[#101828]">Waiting for you</p>
            <p><Link href="/actions" className="underline">{d.countsToApprove} count(s) to approve</Link></p>
            <p><Link href="/procurement" className="underline">{d.ordersToApprove} order(s) to approve</Link></p>
          </div>
        </div>
      )}
    </section>
  );
}
