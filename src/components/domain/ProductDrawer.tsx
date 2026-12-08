'use client';

// /src/components/domain/ProductDrawer.tsx
// Detail of one store × material: live position, why the confidence score is
// what it is, the latest stock events, stock at other stores and open cases.

import React from 'react';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import { Drawer } from '@/components/ui/Drawer';
import { Badge } from '@/components/ui/Badge';
import { InventoryPosition } from '@/components/domain/InventoryPosition';
import { InventoryConfidenceBar } from '@/components/domain/InventoryConfidenceBar';
import { NetworkPositionMatrix } from '@/components/domain/NetworkPositionMatrix';
import {
  useLive, must, num, qty, humanize, PlanningRow, CASE_TYPE_LABEL, OPEN_STATUSES,
  STOCK_STATUS_BADGE, STOCK_STATUS_LABEL,
} from '@/lib/live';
import { formatAgo } from '@/lib/operations';

interface Detail {
  explanation: { reasons?: string[]; evaluated_at?: string } | null;
  lastCount: { qty: number | null; at: string | null };
  events: { id: string; event_type: string; quantity_delta: number | null; business_timestamp: string; source_system: string; sequence_status: string }[];
  cases: { id: string; case_type: string; severity: string; status: string }[];
}

const EMPTY: Detail = { explanation: null, lastCount: { qty: null, at: null }, events: [], cases: [] };

const EVENT_LABEL: Record<string, string> = {
  SAP_CHECKPOINT: 'SAP stock checkpoint',
  SALE: 'Sale',
  SALE_REVERSAL: 'Sale reversed',
  RETURN: 'Customer return',
  GOODS_RECEIPT: 'Goods received',
  TRANSFER_IN: 'Transfer in',
  TRANSFER_OUT: 'Transfer out',
  DAMAGE: 'Damage write-off',
  EXPIRY: 'Expiry write-off',
  PHYSICAL_COUNT: 'Physical count',
  COUNT_ADJUSTMENT: 'Count adjustment',
  MANUAL_ADJUSTMENT: 'Manual adjustment',
  RESERVATION: 'Reserved',
  RESERVATION_RELEASE: 'Reservation released',
};

export function ProductDrawer({ row, onClose }: { row: PlanningRow | null; onClose: () => void }) {
  const { data, loading, error } = useLive<Detail>(async () => {
    const [pos, events, cases] = await Promise.all([
      supabase.from('inventory_position')
        .select('confidence_explanation, last_physical_count_qty, last_physical_count_at')
        .eq('location_id', row!.store_id).eq('material_id', row!.material_id).maybeSingle(),
      supabase.from('inventory_events')
        .select('id, event_type, quantity_delta, business_timestamp, source_system, sequence_status')
        .eq('location_id', row!.store_id).eq('material_id', row!.material_id)
        .order('business_timestamp', { ascending: false }).limit(15),
      supabase.from('operational_cases')
        .select('id, case_type, severity, status')
        .eq('location_id', row!.store_id).eq('material_id', row!.material_id).in('status', OPEN_STATUSES),
    ]);
    if (pos.error) throw new Error(pos.error.message);
    return {
      explanation: (pos.data?.confidence_explanation as Detail['explanation']) ?? null,
      lastCount: { qty: num(pos.data?.last_physical_count_qty), at: pos.data?.last_physical_count_at ?? null },
      events: must(events) as Detail['events'],
      cases: must(cases) as Detail['cases'],
    };
  }, [row?.store_id, row?.material_id], EMPTY, Boolean(row));

  if (!row) return null;
  const reasons = data.explanation?.reasons ?? [];

  return (
    <Drawer
      isOpen={Boolean(row)}
      onClose={onClose}
      title={row.description ?? row.sku}
      subtitle={`SKU ${row.sku} · ${row.store_name ?? ''}`}
      badge={<Badge status={STOCK_STATUS_BADGE[row.stock_status] ?? 'neutral'} size="sm">{STOCK_STATUS_LABEL[row.stock_status] ?? row.stock_status}</Badge>}
      width="lg"
    >
      <div className="space-y-5">
        <section className="space-y-2">
          <h4 className="text-xs font-semibold uppercase text-[#667085]">Stock position</h4>
          <InventoryPosition
            sellable={row.available_qty ?? 0}
            onHand={row.on_hand_qty ?? 0}
            reserved={row.reserved_qty ?? 0}
            inTransit={row.in_transit_qty ?? 0}
            sapRecorded={row.sap_baseline_qty ?? 0}
            uom={row.uom ?? undefined}
          />
          <dl className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
            <div><dt className="text-[#667085]">Sales / day</dt><dd className="font-mono">{row.forecast_velocity_daily != null ? row.forecast_velocity_daily.toFixed(2) : '—'}</dd></div>
            <div><dt className="text-[#667085]">Days left</dt><dd className="font-mono">{row.runout_days != null ? row.runout_days.toFixed(1) : '—'}</dd></div>
            <div><dt className="text-[#667085]">Safety stock</dt><dd className="font-mono">{qty(row.safety_stock)}</dd></div>
            <div><dt className="text-[#667085]">Reorder point</dt><dd className="font-mono">{qty(row.reorder_point)}</dd></div>
            <div><dt className="text-[#667085]">Lead time</dt><dd className="font-mono">{row.lead_time_days ?? '—'} d</dd></div>
            <div><dt className="text-[#667085]">Unit price</dt><dd className="font-mono">{row.unit_cost != null ? `€${row.unit_cost.toFixed(2)}` : '—'}</dd></div>
            <div><dt className="text-[#667085]">Last count</dt><dd className="font-mono">{data.lastCount.at ? `${qty(data.lastCount.qty)} · ${formatAgo(data.lastCount.at)}` : 'never'}</dd></div>
            <div><dt className="text-[#667085]">SAP check</dt><dd>{humanize(row.reconciliation_status) || '—'}</dd></div>
          </dl>
        </section>

        <section className="space-y-2">
          <h4 className="text-xs font-semibold uppercase text-[#667085]">Confidence</h4>
          {row.confidence_score != null ? (
            <InventoryConfidenceBar score={Math.round(row.confidence_score)} />
          ) : (
            <p className="text-xs text-[#667085]">Not scored yet. The confidence engine scores every position on its next run.</p>
          )}
          {reasons.length > 0 && (
            <ul className="list-disc pl-5 text-xs text-[#475467] space-y-0.5">
              {reasons.map((r, i) => <li key={i}>{r}</li>)}
            </ul>
          )}
        </section>

        {data.cases.length > 0 && (
          <section className="space-y-2">
            <h4 className="text-xs font-semibold uppercase text-[#667085]">Open actions</h4>
            <ul className="text-xs space-y-1">
              {data.cases.map((c) => (
                <li key={c.id} className="flex items-center gap-2">
                  <Badge status={c.severity === 'CRITICAL' ? 'critical' : 'warning'} size="sm">{c.severity}</Badge>
                  <span>{CASE_TYPE_LABEL[c.case_type] ?? humanize(c.case_type)} · {humanize(c.status)}</span>
                </li>
              ))}
            </ul>
            <Link href="/actions" className="text-xs font-semibold text-[#14706B]">Work them in the Actions inbox</Link>
          </section>
        )}

        <NetworkPositionMatrix materialId={row.material_id} sku={row.sku} productName={row.description ?? row.sku} currentStoreId={row.store_id} />

        <section className="space-y-2">
          <h4 className="text-xs font-semibold uppercase text-[#667085]">Latest stock events</h4>
          {loading ? <p className="text-xs text-[#667085]">Loading…</p> : error ? (
            <p className="text-xs text-[#B42318]">Could not load: {error}</p>
          ) : data.events.length === 0 ? (
            <p className="text-xs text-[#667085]">No events recorded for this item.</p>
          ) : (
            <ul className="divide-y divide-[#F2F4F7] text-xs">
              {data.events.map((e) => {
                const d = num(e.quantity_delta);
                return (
                  <li key={e.id} className="py-1.5 flex items-center justify-between gap-2">
                    <span>
                      {EVENT_LABEL[e.event_type] ?? humanize(e.event_type)}
                      <span className="text-[#98A2B3]"> · {e.source_system}</span>
                      {e.sequence_status !== 'IN_ORDER' && <span className="text-[#B54708]"> · {humanize(e.sequence_status)}</span>}
                    </span>
                    <span className="font-mono">
                      {d == null ? '' : ['SAP_CHECKPOINT', 'PHYSICAL_COUNT'].includes(e.event_type) ? `= ${d}` : d > 0 ? `+${d}` : d}
                      <span className="text-[#98A2B3] ml-2">{formatAgo(e.business_timestamp)}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </Drawer>
  );
}
