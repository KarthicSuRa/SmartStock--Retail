'use client';

// /src/app/(desktop)/ledger/page.tsx
// SmartStock LiveRetail V2 — Real-Time Inventory Digital Twin & Explainable Timeline

import React, { useState, useMemo, useEffect } from 'react';
import { useStoreContext } from '@/hooks/useStoreContext';
import { supabase, isSupabaseConfigured } from '@/lib/supabase';
import {
  Search, Filter, Database, TrendingUp, Layers, RefreshCw,
  Shield, AlertCircle, Clock, ChevronRight, CheckCircle2, X
} from 'lucide-react';
import InventoryTimeline from '@/components/inventory/InventoryTimeline';

interface InventoryPositionRow {
  sku: string;
  product_name: string;
  uom: string;
  erp_checkpoint_qty: number;
  estimated_on_hand: number;
  sellable_qty: number;
  reserved_qty: number;
  in_transit_qty: number;
  confidence_score: number;
  confidence_classification: 'HIGH' | 'MEDIUM' | 'LOW';
  confidence_explanation?: { score: number; reasons: string[] };
  reconciliation_status: string;
  last_event_at?: string;
  /** Unit value is not carried on inventory_position; null when unknown. */
  unit_price: number | null;
}

export default function LedgerPage() {
  const { tenantId, activeStoreId } = useStoreContext();
  const [positions, setPositions] = useState<InventoryPositionRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [selectedSKU, setSelectedSKU] = useState<InventoryPositionRow | null>(null);

  useEffect(() => {
    fetchPositions();

    if (isSupabaseConfigured) {
      const channel = supabase
        .channel('realtime-positions')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'inventory_position' }, fetchPositions)
        .subscribe();
      return () => {
        supabase.removeChannel(channel);
      };
    }
  }, [tenantId, activeStoreId]);

  const fetchPositions = async () => {
    setLoading(true);
    try {
      if (isSupabaseConfigured) {
        const { data, error } = await supabase
          .from('inventory_position')
          .select('*')
          .eq('tenant_id', tenantId ?? '')
          .eq('location_id', activeStoreId ?? '');

        if (error) throw error;
        if (data) {
          setPositions(
            data.map((row) => ({
              sku: row.sku,
              product_name: row.product_name || row.sku,
              uom: row.uom || 'PC',
              erp_checkpoint_qty: Number(row.erp_checkpoint_qty || 0),
              estimated_on_hand: Number(row.estimated_on_hand || 0),
              sellable_qty: Number(row.sellable_qty || 0),
              reserved_qty: Number(row.reserved_qty || 0),
              in_transit_qty: Number(row.in_transit_qty || 0),
              confidence_score: Number(row.confidence_score ?? 0),
              confidence_classification: row.confidence_classification || 'UNKNOWN',
              confidence_explanation: row.confidence_explanation,
              reconciliation_status: row.reconciliation_status || 'UNKNOWN',
              last_event_at: row.last_event_at,
              unit_price: row.unit_price != null ? Number(row.unit_price) : null,
            }))
          );
          setLoading(false);
          return;
        }
      }

      setPositions([]);
    } catch {
      setPositions([]);
    } finally {
      setLoading(false);
    }
  };

  const filtered = useMemo(() => {
    return positions.filter((item) => {
      const matchSearch =
        item.sku.toLowerCase().includes(search.toLowerCase()) ||
        item.product_name.toLowerCase().includes(search.toLowerCase());
      const matchStatus =
        statusFilter === 'ALL'
          ? true
          : statusFilter === 'LOW_CONFIDENCE'
          ? item.confidence_classification === 'LOW'
          : statusFilter === 'UNEXPLAINED'
          ? item.reconciliation_status === 'UNEXPLAINED_VARIANCE'
          : true;
      return matchSearch && matchStatus;
    });
  }, [positions, search, statusFilter]);

  const totalValuation = useMemo(() => {
    return filtered.reduce((sum, item) => sum + item.estimated_on_hand * (item.unit_price ?? 0), 0);
  }, [filtered]);

  const totalUnits = useMemo(() => {
    return filtered.reduce((sum, item) => sum + item.estimated_on_hand, 0);
  }, [filtered]);

  const getConfidenceBadge = (classification: string, score: number) => {
    switch (classification) {
      case 'HIGH':
        return 'bg-emerald-50 text-emerald-700 border-emerald-200';
      case 'MEDIUM':
        return 'bg-amber-50 text-amber-700 border-amber-200';
      default:
        return 'bg-rose-50 text-rose-700 border-rose-200';
    }
  };

  return (
    <div className="space-y-6">
      {/* KPI Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-xs flex items-center justify-between">
          <div>
            <p className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500">Operational Inventory Value</p>
            <h3 className="text-2xl font-extrabold text-slate-900 font-mono mt-1">
              €{totalValuation.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </h3>
          </div>
          <div className="p-3 rounded-xl bg-blue-50 border border-blue-200 text-blue-600">
            <Database className="w-6 h-6" />
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-xs flex items-center justify-between">
          <div>
            <p className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500">Operational On-Hand Units</p>
            <h3 className="text-2xl font-extrabold text-slate-900 font-mono mt-1">
              {totalUnits.toLocaleString('en-US')} <span className="text-xs text-slate-500 font-normal">PC</span>
            </h3>
          </div>
          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-600">
            <Layers className="w-6 h-6" />
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-xs flex items-center justify-between">
          <div>
            <p className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500">Digital Twin Engine</p>
            <h3 className="text-base font-extrabold text-emerald-700 font-mono mt-1 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping" />
              Canonical Event Ledger
            </h3>
          </div>
          <div className="p-3 rounded-xl bg-purple-50 border border-purple-200 text-purple-600">
            <TrendingUp className="w-6 h-6" />
          </div>
        </div>
      </div>

      {/* Controls */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-xs flex flex-col md:flex-row items-center justify-between gap-4">
        <div className="flex items-center gap-3 w-full md:w-auto">
          <div className="relative flex-1 md:w-80">
            <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search material SKU or name..."
              className="bg-slate-50 border border-slate-200 text-slate-900 text-xs rounded-xl pl-9 pr-4 py-2.5 w-full focus:bg-white focus:outline-none focus:border-blue-600 font-medium placeholder-slate-400"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="bg-slate-50 border border-slate-200 text-slate-900 text-xs font-bold rounded-xl px-4 py-2.5 focus:bg-white focus:outline-none focus:border-blue-600"
          >
            <option value="ALL">All Materials</option>
            <option value="LOW_CONFIDENCE">Low Confidence (&lt;70%)</option>
            <option value="UNEXPLAINED">Unexplained SAP Variance</option>
          </select>
        </div>

        <span className="text-xs text-slate-500 font-mono">
          Showing <strong>{filtered.length}</strong> material positions
        </span>
      </div>

      {/* Digital Twin Table */}
      <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-xs">
        {loading ? (
          <div className="flex items-center justify-center py-20 text-slate-500 text-sm gap-3">
            <RefreshCw className="w-5 h-5 animate-spin text-blue-600" />
            <span>Loading inventory positions...</span>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-extrabold text-slate-600 uppercase tracking-wider">
                  <th className="py-4 px-6">Material</th>
                  <th className="py-4 px-4 text-center">Confidence</th>
                  <th className="py-4 px-4 text-right">SAP Checkpoint</th>
                  <th className="py-4 px-4 text-right font-bold text-blue-700">Estimated On-Hand</th>
                  <th className="py-4 px-4 text-right">Sellable</th>
                  <th className="py-4 px-4 text-right">Reserved</th>
                  <th className="py-4 px-4 text-right">In-Transit</th>
                  <th className="py-4 px-6 text-center">Timeline</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono text-slate-700">
                {filtered.map((item) => (
                  <tr
                    key={item.sku}
                    onClick={() => setSelectedSKU(item)}
                    className="hover:bg-blue-50/40 cursor-pointer transition-colors group"
                  >
                    <td className="py-4 px-6">
                      <div className="font-bold text-slate-900">{item.sku}</div>
                      <div className="font-sans text-[11px] text-slate-500 font-medium">{item.product_name}</div>
                    </td>

                    <td className="py-4 px-4 text-center">
                      <span
                        className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-extrabold border ${getConfidenceBadge(
                          item.confidence_classification,
                          item.confidence_score
                        )}`}
                        title={item.confidence_explanation?.reasons.join(', ')}
                      >
                        <Shield className="w-3 h-3" />
                        {item.confidence_score}%
                      </span>
                    </td>

                    <td className="py-4 px-4 text-right text-slate-500 font-semibold">
                      {item.erp_checkpoint_qty} {item.uom}
                    </td>

                    <td className="py-4 px-4 text-right font-extrabold text-blue-700 text-sm">
                      {item.estimated_on_hand} {item.uom}
                    </td>

                    <td className="py-4 px-4 text-right font-semibold text-emerald-700">
                      {item.sellable_qty} {item.uom}
                    </td>

                    <td className="py-4 px-4 text-right text-slate-400">
                      {item.reserved_qty} {item.uom}
                    </td>

                    <td className="py-4 px-4 text-right text-indigo-600 font-semibold">
                      +{item.in_transit_qty} {item.uom}
                    </td>

                    <td className="py-4 px-6 text-center">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedSKU(item);
                        }}
                        className="p-1.5 rounded-lg bg-slate-100 group-hover:bg-blue-600 group-hover:text-white text-slate-600 transition inline-flex items-center gap-1 text-[11px] font-bold font-sans px-2.5"
                      >
                        <Clock className="w-3.5 h-3.5" /> Explain
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Explainable Event Timeline Drawer / Modal */}
      {selectedSKU && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-2xl">
            <InventoryTimeline
              tenantId={tenantId || 'default-tenant'}
              locationId={activeStoreId || '1001'}
              sku={selectedSKU.sku}
              productName={selectedSKU.product_name}
              currentStock={selectedSKU.estimated_on_hand}
              checkpointQty={selectedSKU.erp_checkpoint_qty}
              confidenceScore={selectedSKU.confidence_score}
              onClose={() => setSelectedSKU(null)}
            />
          </div>
        </div>
      )}
    </div>
  );
}
