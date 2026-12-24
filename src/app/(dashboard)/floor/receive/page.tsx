'use client';

// Book what arrived for orders raised in SAP. Used only while SAP is not
// connected; with SAP, goods receipts are synced from there.

import React, { useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useLive, must, qty } from '@/lib/live';

interface Due { id: string; sku: string; description: string | null; qty_rounded: number | null; qty_requested: number; uom: string | null; vendor_master: { vendor_name: string } | null }

export default function ReceivePage() {
  const { activeStoreId, tenantId } = useStoreContext();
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
    </div>
  );
}
