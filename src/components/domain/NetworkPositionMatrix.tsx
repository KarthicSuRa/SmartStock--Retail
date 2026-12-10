'use client';

// /src/components/domain/NetworkPositionMatrix.tsx
// Stock of one material across every store the user can see, from the live
// planning view. A store can spare stock above the larger of its reorder point
// and safety stock (the same rule the transfer optimizer uses).

import React from 'react';
import { Badge } from '../ui/Badge';
import { supabase } from '@/lib/supabase';
import { useLive, must, num, qty, STOCK_STATUS_BADGE, STOCK_STATUS_LABEL } from '@/lib/live';

export interface NetworkPositionMatrixProps {
  materialId: string;
  sku: string;
  productName: string;
  currentStoreId?: string | null;
  className?: string;
}

interface Node {
  store_id: string;
  store_name: string | null;
  available_qty: number | null;
  runout_days: number | null;
  reorder_point: number | null;
  safety_stock: number | null;
  stock_status: string;
  uom: string | null;
}

export function spareQty(n: Pick<Node, 'available_qty' | 'reorder_point' | 'safety_stock' | 'stock_status'>): number | null {
  if (n.stock_status !== 'HEALTHY') return 0;
  const rop = num(n.reorder_point);
  const ss = num(n.safety_stock);
  if (rop == null && ss == null) return null;
  return Math.max(0, Math.floor((num(n.available_qty) ?? 0) - Math.max(rop ?? 0, ss ?? 0)));
}

export const NetworkPositionMatrix: React.FC<NetworkPositionMatrixProps> = ({
  materialId,
  sku,
  productName,
  currentStoreId,
  className = '',
}) => {
  const { data: nodes, loading, error } = useLive<Node[]>(
    async () => must(await supabase
      .from('v_inventory_planning')
      .select('store_id, store_name, available_qty, runout_days, reorder_point, safety_stock, stock_status, uom')
      .eq('material_id', materialId)
      .order('store_name')) as Node[],
    [materialId],
    [],
    Boolean(materialId),
  );

  return (
    <div className={`op-card p-4 bg-white border border-[#E4E7EC] rounded-[8px] space-y-3 ${className}`}>
      <div className="flex items-center justify-between border-b border-[#EAECF0] pb-2">
        <div>
          <h4 className="text-xs font-semibold text-[#101828]">Stock across stores</h4>
          <p className="text-[11px] text-[#667085]">{productName} ({sku})</p>
        </div>
        <span className="text-[10px] font-mono text-[#667085]">{nodes.length} store{nodes.length === 1 ? '' : 's'}</span>
      </div>

      {loading ? (
        <p className="text-xs text-[#667085]">Loading…</p>
      ) : error ? (
        <p className="text-xs text-[#B42318]">Could not load: {error}</p>
      ) : nodes.length === 0 ? (
        <p className="text-xs text-[#667085]">No store holds a position for this item.</p>
      ) : (
        <div className="divide-y divide-[#F2F4F7] text-xs">
          {nodes.map((node) => {
            const spare = spareQty(node);
            return (
              <div key={node.store_id} className="py-2 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-medium text-[#101828] truncate">{node.store_name ?? node.store_id}</span>
                  {node.store_id === currentStoreId && <span className="text-[10px] text-[#667085]">(this store)</span>}
                  {node.store_id !== currentStoreId && spare != null && spare > 0 && (
                    <span className="text-[10px] font-semibold px-1.5 rounded bg-[#E8F4F3] text-[#14706B]">
                      can spare {spare}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-3 font-mono shrink-0">
                  <span className="text-[#667085]">{node.runout_days != null ? `${Number(node.runout_days).toFixed(1)} d` : '— d'}</span>
                  <strong className="text-[#101828] w-20 text-right">{qty(num(node.available_qty), node.uom)}</strong>
                  <Badge status={STOCK_STATUS_BADGE[node.stock_status] ?? 'neutral'} size="sm">
                    {STOCK_STATUS_LABEL[node.stock_status] ?? node.stock_status}
                  </Badge>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
