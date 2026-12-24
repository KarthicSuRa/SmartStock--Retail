'use client';

// On a stock-out case: what is already on order, and the way to order.

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import { OPEN_ORDER_STATUSES, orderLine, type OpenOrder } from '@/lib/decisions';

export function CaseOrderStatus({ storeId, materialId }: { storeId: string; materialId: string }) {
  const [orders, setOrders] = useState<OpenOrder[] | null>(null);

  useEffect(() => {
    let live = true;
    setOrders(null);
    supabase.from('staged_prs').select('qty_rounded, qty_requested, uom, status')
      .eq('store_id', storeId).eq('material_id', materialId).in('status', OPEN_ORDER_STATUSES)
      // Requisitions raised weeks ago have arrived or lapsed.
      .gte('created_at', new Date(Date.now() - 6 * 86400_000).toISOString())
      .order('created_at', { ascending: false }).limit(5)
      .then(({ data, error }) => { if (live && !error) setOrders((data ?? []) as OpenOrder[]); });
    return () => { live = false; };
  }, [storeId, materialId]);

  if (!orders) return null;
  return (
    <div className="p-3 rounded-[6px] border border-[#EAECF0] bg-white text-xs space-y-2">
      <h4 className="font-semibold text-[#667085]">On order</h4>
      {orders.length === 0
        ? <p className="text-[#B42318] font-semibold">Nothing ordered yet.</p>
        : <ul>{orders.map((o, i) => <li key={i}>{orderLine(o)}</li>)}</ul>}
      <Link href={orders.length ? '/procurement' : '/replenishment'} className="inline-block font-semibold text-[#14706B] underline">
        {orders.length ? 'See the order' : 'Order this item'}
      </Link>
    </div>
  );
}
