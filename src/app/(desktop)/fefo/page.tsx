'use client';

import { translateString } from '@/i18n/runtime';
import { ReducePrices } from '@/components/domain/ReducePrices';
import React, { useState, useEffect } from 'react';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { FefoActionCard } from '@/components/inventory/FefoActionCard';
import { Tag, AlertOctagon, RefreshCw } from 'lucide-react';

export default function DesktopFefoPage() {
  const { tenantId, activeStoreId } = useStoreContext();
  const [fefoItems, setFefoItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  const [loadError, setLoadError] = useState<string | null>(null);

  // Live FEFO recommendations for the active store. No sample fallback.
  useEffect(() => {
    if (!tenantId || !activeStoreId) {
      setFefoItems([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    supabase.functions.invoke('fefo-recommendations', {
      body: { store_id: activeStoreId }
    }).then(({ data, error }) => {
      if (error) throw error;
      // fefo-recommendations returns { count, total_value_at_risk, items }
      setFefoItems(Array.isArray(data?.items) ? data.items : []);
    }).catch(() => {
      setFefoItems([]);
      setLoadError('Could not load FEFO recommendations.');
    }).finally(() => setLoading(false));
  }, [tenantId, activeStoreId]);

  // SmartStock does not post stock transport orders: the SAP adapter refuses UB
  // documents, so the transfer is created in SAP by the planner.
  const handleTransfer = (sku: string, targetStoreId: string, qty: number) => {
    alert(translateString(`Create this transfer in SAP:\n${qty} units of ${sku} to store ${targetStoreId}.\nSmartStock does not post stock transport orders.`));
  };

  return (
    <div className="space-y-6">
      {loadError && (
        <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">{loadError}</div>
      )}
      {!loading && !loadError && fefoItems.length === 0 && (
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm text-slate-600">No batches at expiry risk for this store.</div>
      )}

      {/* Banner (White Theme) */}
      <div className="bg-white border border-slate-200 rounded-xl p-6 shadow-xs flex flex-col md:flex-row justify-between items-center gap-4">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="px-2.5 py-0.5 rounded-full text-2xs font-extrabold bg-purple-50 text-purple-700 border border-purple-200 ">
              FEFO Multi-Echelon Algorithm
            </span>
          </div>
          <h2 className="text-2xl font-extrabold text-slate-900">FEFO Expiry Rebalancing Engine</h2>
          <p className="text-xs text-slate-500 mt-1 font-medium">
            Automated markdown pricing, lateral store transfers & food waste minimization recommendations.
          </p>
        </div>

        <div className="px-4 py-2 bg-purple-50 border border-purple-200 text-purple-700 rounded-xl font-mono text-xs font-bold">
          {fefoItems.length} Batches at Risk
        </div>
      </div>

      <ReducePrices />

      {loading && (
        <div className="flex items-center justify-center py-20 text-slate-500 text-sm gap-3 bg-white rounded-xl border border-slate-200 shadow-xs">
          <RefreshCw className="w-5 h-5 animate-spin text-purple-600" />
          <span>Running FEFO expiry risk model against active store batches...</span>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {fefoItems.map(item => (
          <div key={item.batch_id ?? item.sku + item.batch_number} className="bg-white border border-slate-200 rounded-xl p-2 shadow-xs">
            <FefoActionCard
              item={item}
              onTransfer={(targetStoreId, qty) => handleTransfer(item.sku, targetStoreId, qty)}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
