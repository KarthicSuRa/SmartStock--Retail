'use client';

// Book what arrived for orders raised in SAP. Used only while SAP is not
// connected; with SAP, goods receipts are synced from there.

import React, { useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useLive, must, qty } from '@/lib/live';
import { MANAGER_ROLES, formatAgo } from '@/lib/operations';

interface Due { id: string; sku: string; description: string | null; qty_rounded: number | null; qty_requested: number; uom: string | null; vendor_master: { vendor_name: string } | null }

export default function ReceivePage() {
  const { activeStoreId, tenantId, userId, verifiedRole } = useStoreContext();
  const [undoing, setUndoing] = useState<string | null>(null);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [expiry, setExpiry] = useState<Record<string, string>>({});
  const [confirming, setConfirming] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [changes, setChanges] = useState(0);

  const due = useLive(async () => {
    const here = must(await supabase.rpc('can_receive_here')) as boolean;
    const rows = must(await supabase.from('staged_prs')
      .select('id, sku, description, qty_rounded, qty_requested, uom, vendor_master(vendor_name)')
      .eq('store_id', activeStoreId!).eq('status', 'raised_in_sap').neq('fulfillment_method', 'STO')
      .order('created_at').limit(100)) as unknown as Due[];
    return { here, rows };
  }, [activeStoreId, changes], { here: true, rows: [] as Due[] }, Boolean(tenantId && activeStoreId));

  const received = useLive(async () => {
    const start = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
    const [events, undone] = await Promise.all([
      supabase.from('inventory_events').select('id, quantity_delta, business_timestamp, raw_payload, metadata')
        .eq('location_id', activeStoreId!).eq('event_type', 'GOODS_RECEIPT').eq('source_system', 'PWA').gte('business_timestamp', start)
        .order('business_timestamp', { ascending: false }).limit(30),
      supabase.from('inventory_events').select('causation_id')
        .eq('location_id', activeStoreId!).eq('reference_type', 'RECEIPT_UNDO').gte('business_timestamp', start),
    ]);
    const gone = new Set((must(undone) as { causation_id: string }[]).map((u) => u.causation_id));
    return (must(events) as { id: string; quantity_delta: number; business_timestamp: string; raw_payload: { sku?: string } | null; metadata: { posted_by?: string } | null }[])
      .map((e) => ({ ...e, undone: gone.has(e.id) }));
  }, [activeStoreId, changes], [], Boolean(tenantId && activeStoreId));

  // The server decides; this only hides the button where it would refuse.
  const mayUndo = (e: { business_timestamp: string; metadata: { posted_by?: string } | null }) => {
    const age = Date.now() - Date.parse(e.business_timestamp);
    return (e.metadata?.posted_by === userId && age < 15 * 60_000) || (MANAGER_ROLES.has(verifiedRole ?? '') && age < 24 * 3600_000);
  };

  const undo = async (id: string) => {
    if (undoing !== id) return setUndoing(id);
    const { error } = await supabase.rpc('undo_receipt', { p_event_id: id });
    setUndoing(null);
    setMessage(error ? { ok: false, text: error.message } : { ok: true, text: 'Delivery undone. The order is due again.' });
    setChanges((n) => n + 1);
  };

  const receive = async (d: Due) => {
    const ordered = Number(d.qty_rounded ?? d.qty_requested);
    const arrived = Number(amounts[d.id] ?? ordered);
    if (!Number.isFinite(arrived) || arrived < 0) return setMessage({ ok: false, text: 'Enter how many arrived.' });
    // A different number than ordered is asked about once.
    if (arrived !== ordered && confirming !== d.id) return setConfirming(d.id);
    setBusy(d.id);
    const { error } = await supabase.rpc('receive_delivery', { p_requisition: d.id, p_qty: arrived, p_expiry: expiry[d.id] || null });
    setBusy(null);
    setConfirming(null);
    setMessage(error ? { ok: false, text: error.message } : { ok: true, text: `Received ${arrived} × ${d.description ?? d.sku}. Stock figures update within a minute.` });
    setChanges((n) => n + 1);
  };

  return (
    <div className="space-y-3">
      <div>
        <h1 className="text-base font-semibold">Receive a delivery</h1>
        <p className="text-xs text-[#667085]">Check what arrived against the order.</p>
      </div>
      {message && <p role="status" className={`text-xs font-semibold ${message.ok ? 'text-[#067647]' : 'text-[#B42318]'}`}>{message.text}</p>}
      {due.error ? <p className="text-xs text-[#B42318]">Could not load: {due.error}</p>
        : !due.data.here ? <p className="text-xs text-[#667085]">SAP is connected, so deliveries are booked in SAP.</p>
        : due.data.rows.length === 0 ? <p className="text-xs text-[#667085]">{due.loading ? 'Loading…' : 'No deliveries are due.'}</p>
        : due.data.rows.map((d) => (
          <div key={d.id} data-sku={d.sku} className="bg-white border border-[#E4E7EC] rounded-[8px] p-3 space-y-2 text-xs">
            <p className="font-semibold text-sm">{d.description ?? d.sku}</p>
            <p className="text-[#667085]">{d.vendor_master?.vendor_name ?? 'Supplier unknown'} · ordered {qty(d.qty_rounded ?? d.qty_requested, d.uom)}</p>
            <div className="grid grid-cols-2 gap-2">
              <label className="font-semibold text-[#344054]">Arrived
                <input type="number" min={0} inputMode="decimal" value={amounts[d.id] ?? String(d.qty_rounded ?? d.qty_requested)}
                  onChange={(e) => { setAmounts({ ...amounts, [d.id]: e.target.value }); setConfirming(null); }}
                  className="mt-1 w-full px-3 py-2 text-sm font-mono border border-[#D0D5DD] rounded-[6px]" />
              </label>
              <label className="font-semibold text-[#344054]">Best before (optional)
                <input type="date" value={expiry[d.id] ?? ''} onChange={(e) => setExpiry({ ...expiry, [d.id]: e.target.value })}
                  className="mt-1 w-full px-2 py-2 text-sm border border-[#D0D5DD] rounded-[6px]" />
              </label>
            </div>
            {confirming === d.id && <p role="alert" className="font-semibold text-[#B54708]">That is not the quantity ordered. Tap again to book it.</p>}
            <button onClick={() => receive(d)} disabled={busy === d.id}
              className="w-full py-2.5 rounded-[8px] bg-[#14706B] text-white text-sm font-semibold disabled:opacity-40">
              {confirming === d.id ? 'Yes, book it' : 'Received'}
            </button>
          </div>
        ))}
      {received.data.length > 0 && (
        <div className="bg-white border border-[#E4E7EC] rounded-[8px] p-3">
          <h2 className="text-xs font-semibold text-[#667085] mb-1">Received today</h2>
          <ul className="divide-y divide-[#F2F4F7] text-xs">
            {received.data.map((e) => (
              <li key={e.id} className="py-1.5 flex justify-between gap-2">
                <span className="font-mono">{e.raw_payload?.sku ?? '—'}</span>
                <span className="flex items-center gap-2 text-[#667085]">
                  <span className={`font-mono ${e.undone ? 'line-through' : ''}`}>{Number(e.quantity_delta)} · {formatAgo(e.business_timestamp)}</span>
                  {e.undone ? <span>undone</span> : mayUndo(e) && (
                    <button onClick={() => undo(e.id)} className="font-semibold text-[#175CD3] px-1.5 py-1">{undoing === e.id ? 'Confirm undo' : 'Undo'}</button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
