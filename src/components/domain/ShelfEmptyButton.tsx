'use client';

// One tap from a scan: "this shelf is empty".

import React, { useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';

export function ShelfEmptyButton({ sku }: { sku: string }) {
  const { activeStoreId } = useStoreContext();
  const [state, setState] = useState<{ busy?: boolean; text?: string; ok?: boolean }>({});

  const report = async () => {
    setState({ busy: true });
    const item = await supabase.from('material_master').select('id').eq('sku', sku).maybeSingle();
    const res = item.data
      ? await supabase.rpc('report_empty_shelf', { p_store: activeStoreId, p_material: item.data.id })
      : null;
    if (!res || res.error) return setState({ ok: false, text: res?.error?.message ?? 'Could not report it. Try again when online.' });
    const data = res.data as { task_created: boolean; stock_expected: boolean };
    setState({
      ok: true,
      text: !data.task_created ? 'Already reported.'
        : data.stock_expected ? 'Reported. Check the back store.' : 'Reported. No stock is expected; your manager is told.',
    });
  };

  if (state.text) return <span role="status" className={`text-xs font-semibold ${state.ok ? 'text-emerald-700' : 'text-red-700'}`}>{state.text}</span>;
  return (
    <button onClick={report} disabled={state.busy || !activeStoreId}
      className="px-3 py-2 rounded-lg bg-amber-500 text-white text-xs font-bold disabled:opacity-40">
      {state.busy ? 'Reporting…' : 'Shelf empty'}
    </button>
  );
}
