'use client';

// Stock that will not sell before its date at the current rate, with a suggested
// price reduction. SmartStock does not change till prices.

import React from 'react';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useLive } from '@/lib/live';
import { fetchReductions, type ExpiringBatch } from '@/lib/store-day-data';
import { reductionText } from '@/components/domain/MorningList';

export function ReducePrices() {
  const { activeStoreId, tenantId } = useStoreContext();
  const list = useLive<ExpiringBatch[]>(() => fetchReductions(activeStoreId!), [activeStoreId], [], Boolean(tenantId && activeStoreId));
  return (
    <section className="bg-white border border-slate-200 rounded-xl p-4 text-xs space-y-2">
      <h2 className="text-sm font-bold text-slate-900">Reduce the price</h2>
      <p className="text-slate-500">Suggestions from the expiry date and daily sales. Change the price at the till or shelf yourself.</p>
      {list.error ? <p className="text-red-700">Could not load: {list.error}</p>
        : list.data.length === 0 ? <p className="text-slate-500">Nothing needs a reduction.</p> : (
          <ul className="divide-y divide-slate-100">
            {list.data.map((b) => (
              <li key={b.id} className="py-1.5 flex justify-between gap-3">
                <span>{b.name} · {b.remaining} left · {b.daysLeft < 0 ? 'expired' : b.daysLeft === 0 ? 'expires today' : `${b.daysLeft} day(s)`}</span>
                <span className="font-semibold text-amber-700">{reductionText(b)}</span>
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}
