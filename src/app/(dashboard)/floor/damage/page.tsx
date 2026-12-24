'use client';

// /src/app/(dashboard)/floor/damage/page.tsx
// Damage and write-off log on the floor. A write-off becomes a DAMAGE stock
// event through pwa-offline-sync → ingestion-gateway, which lowers SmartStock's
// stock at once. Online, the server's answer is shown immediately; offline,
// the entry is saved on the device and sent when the connection returns.

import React, { useEffect, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useOfflineQueue } from '@/hooks/useOfflineQueue';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useLive, must, num } from '@/lib/live';
import { MANAGER_ROLES, formatAgo } from '@/lib/operations';
import { writeOffWarning } from '@/lib/write-off';
import { CloudOff, CheckCircle2, AlertTriangle, X } from 'lucide-react';

const REASONS = ['Expired', 'Damaged packaging', 'Spillage', 'Theft', 'Temperature damage', 'Pest damage', 'Other'];

interface Product { id: string; sku: string; description: string | null; base_uom: string | null; standard_price: number | null }

export default function DamageLogPage() {
  const { activeStoreId, tenantId, userId, verifiedRole } = useStoreContext();
  const { pendingCount, rejected, dismissRejected, enqueue } = useOfflineQueue();
  const [sku, setSku] = useState('');
  const [product, setProduct] = useState<Product | null>(null);
  const [lookup, setLookup] = useState<'idle' | 'searching' | 'notfound'>('idle');
  const [quantity, setQuantity] = useState('1');
  const [reason, setReason] = useState(REASONS[1]);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'queued' | 'error'; text: string } | null>(null);

  // Stock of the chosen item, to question an unusual quantity. Never shown.
  const [onHand, setOnHand] = useState<number | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [changes, setChanges] = useState(0);

  // Arriving from a scan or a case: the item is already known.
  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get('sku');
    if (code) setSku(code);
  }, []);

  // Product name for the scanned or typed SKU, so the wrong item is not written off.
  useEffect(() => {
    const code = sku.trim();
    setProduct(null);
    if (code.length < 2 || !tenantId) { setLookup('idle'); return; }
    setLookup('searching');
    const t = setTimeout(async () => {
      const { data } = await supabase.from('material_master').select('id, sku, description, base_uom, standard_price').eq('sku', code).maybeSingle();
      setProduct((data as Product) ?? null);
      setLookup(data ? 'idle' : 'notfound');
    }, 300);
    return () => clearTimeout(t);
  }, [sku, tenantId]);

  useEffect(() => {
    setOnHand(null);
    if (!product || !activeStoreId) return;
    let live = true;
    supabase.from('inventory_position').select('estimated_on_hand')
      .eq('location_id', activeStoreId).eq('material_id', product.id).maybeSingle()
      .then(({ data }) => { if (live && data) setOnHand(Number(data.estimated_on_hand)); });
    return () => { live = false; };
  }, [product?.id, activeStoreId]); // eslint-disable-line react-hooks/exhaustive-deps
  // A changed item or quantity has to be confirmed again.
  useEffect(() => setConfirming(false), [product?.id, quantity]);

  const today = useLive(async () => {
    const start = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
    const events = must(await supabase.from('inventory_events')
      .select('id, material_id, quantity_delta, business_timestamp, raw_payload, metadata')
      .eq('location_id', activeStoreId!).eq('event_type', 'DAMAGE').gte('business_timestamp', start)
      .order('business_timestamp', { ascending: false }).limit(50)) as { id: string; material_id: string; quantity_delta: number; business_timestamp: string; raw_payload: { sku?: string; reason?: string } | null; metadata: { posted_by?: string } | null }[];
    const undos = must(await supabase.from('inventory_events')
      .select('reference_id')
      .eq('location_id', activeStoreId!).eq('reference_type', 'DAMAGE_UNDO').gte('business_timestamp', start)) as { reference_id: string }[];
    const undone = new Set(undos.map((u) => u.reference_id));
    return events.map((e) => ({ ...e, undone: undone.has(e.id) }));
  }, [activeStoreId, result?.text, changes], [], Boolean(tenantId && activeStoreId));

  const qty = Number(quantity);
  const valid = Boolean(product) && Number.isFinite(qty) && qty > 0;
  const warning = valid ? writeOffWarning(qty, onHand, product?.standard_price == null ? null : Number(product.standard_price)) : null;

  // The server decides who may undo what; this only hides the button where it
  // would certainly refuse.
  const mayUndo = (e: { business_timestamp: string; metadata: { posted_by?: string } | null }) => {
    const age = Date.now() - Date.parse(e.business_timestamp);
    return (e.metadata?.posted_by === userId && age < 15 * 60_000) || (MANAGER_ROLES.has(verifiedRole ?? '') && age < 24 * 3600_000);
  };

  const undo = async (id: string) => {
    if (undoing !== id) { setUndoing(id); return; }
    const { error } = await supabase.rpc('undo_write_off', { p_event_id: id });
    setUndoing(null);
    setResult(error
      ? { tone: 'error', text: `Not undone: ${error.message}` }
      : { tone: 'ok', text: 'Write-off undone. Stock figures update when SmartStock processes the change.' });
    setChanges((n) => n + 1);
  };

  const submit = async () => {
    if (!valid || !activeStoreId || !product) return;
    if (warning && !confirming) { setConfirming(true); return; }
    setConfirming(false);
    const payload = { store_id: activeStoreId, sku: product.sku, quantity: qty, reason: note.trim() ? `${reason}: ${note.trim()}` : reason, scanned_at: new Date().toISOString() };
    setSaving(true);
    setResult(null);
    if (!navigator.onLine) {
      await enqueue({ type: 'DAMAGE_LOG', payload });
      setSaving(false);
      setResult({ tone: 'queued', text: `Saved on this device: ${qty} × ${product.description ?? product.sku}. It is sent when you are back online.` });
      reset();
      return;
    }
    const clientId = `DAMAGE_LOG_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const { data, error } = await supabase.functions.invoke('pwa-offline-sync', {
      body: { action_type: 'damage_log', items: [{ ...payload, client_id: clientId }] },
    });
    setSaving(false);
    if (error) {
      // Network or server trouble: keep it on the device rather than lose it.
      await enqueue({ type: 'DAMAGE_LOG', payload });
      setResult({ tone: 'queued', text: 'Could not reach the server; saved on this device and sent automatically.' });
      reset();
      return;
    }
    const refusal = data?.rejected?.[0]?.reason as string | undefined;
    if (refusal) { setResult({ tone: 'error', text: `Not written off: ${refusal}` }); return; }
    if (navigator.vibrate) navigator.vibrate([30, 50, 30]);
    setResult({ tone: 'ok', text: data?.duplicates ? 'Already recorded.' : `Written off: ${qty} × ${product.description ?? product.sku}. Stock figures update when SmartStock processes the change.` });
    reset();
  };

  const reset = () => { setSku(''); setQuantity('1'); setNote(''); setProduct(null); };

  return (
    <div className="space-y-3">
      <div>
        <h1 className="text-base font-semibold">Damage and write-off</h1>
        <p className="text-xs text-[#667085]">Removes the stock from SmartStock straight away.</p>
      </div>

      {rejected.length > 0 && (
        <div className="bg-[#FEF3F2] border border-[#FDA29B] rounded-[8px] p-3 space-y-2">
          <p className="text-xs font-semibold text-[#B42318]">Saved entries the server refused</p>
          {rejected.map((r) => (
            <div key={r.id} className="flex items-start justify-between gap-2 text-xs">
              <span>{r.payload?.quantity} × {r.payload?.sku}: {r.reason}</span>
              <button onClick={() => dismissRejected(r.id)} aria-label="Dismiss"><X className="w-3.5 h-3.5 text-[#B42318]" /></button>
            </div>
          ))}
        </div>
      )}
      {pendingCount > 0 && (
        <p className="text-xs text-[#B54708] flex items-center gap-1"><CloudOff className="w-3.5 h-3.5" /> {pendingCount} entr{pendingCount === 1 ? 'y' : 'ies'} waiting to be sent.</p>
      )}

      <div className="bg-white rounded-[8px] border border-[#E4E7EC] p-3 space-y-3">
        <label className="block text-xs font-semibold text-[#344054]">SKU or barcode
          <input value={sku} onChange={(e) => setSku(e.target.value)} autoFocus placeholder="Scan or type"
            className="mt-1 w-full px-3 py-2.5 text-sm font-mono border border-[#D0D5DD] rounded-[6px]" />
        </label>
        {product && <p className="text-xs text-[#067647] font-semibold">{product.description ?? product.sku}</p>}
        {lookup === 'notfound' && <p className="text-xs text-[#B42318]">Not in the product master. Check the SKU.</p>}

        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs font-semibold text-[#344054]">Quantity{product?.base_uom ? ` (${product.base_uom})` : ''}
            <input type="number" min={0} inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)}
              className="mt-1 w-full px-3 py-2.5 text-sm font-mono border border-[#D0D5DD] rounded-[6px]" />
          </label>
          <label className="text-xs font-semibold text-[#344054]">Reason
            <select value={reason} onChange={(e) => setReason(e.target.value)} className="mt-1 w-full px-2 py-2.5 text-sm border border-[#D0D5DD] rounded-[6px]">
              {REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </label>
        </div>
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" className="w-full px-3 py-2 text-xs border border-[#D0D5DD] rounded-[6px]" />

        {confirming && warning && (
          <p role="alert" className="text-xs font-semibold text-[#B54708] bg-[#FFFAEB] border border-[#FEDF89] rounded-[6px] p-2 flex items-start gap-1.5">
            <AlertTriangle className="w-4 h-4 shrink-0" /> {warning} Check the quantity, then tap again to write it off.
          </p>
        )}

        <button onClick={submit} disabled={!valid || saving}
          className="w-full py-3 rounded-[8px] bg-[#B42318] text-white text-sm font-semibold disabled:opacity-40">
          {saving ? 'Recording…' : confirming ? `Yes, write off ${qty} ${product?.base_uom ?? ''}` : valid ? `Write off ${qty} ${product?.base_uom ?? ''}` : 'Write off'}
        </button>

        {result && (
          <p className={`text-xs flex items-start gap-1.5 ${result.tone === 'ok' ? 'text-[#067647]' : result.tone === 'queued' ? 'text-[#B54708]' : 'text-[#B42318]'}`}>
            {result.tone === 'ok' ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : result.tone === 'queued' ? <CloudOff className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
            {result.text}
          </p>
        )}
      </div>

      <div className="bg-white rounded-[8px] border border-[#E4E7EC] p-3">
        <h2 className="text-xs font-semibold text-[#667085] mb-2">Written off today</h2>
        {today.error ? <p className="text-xs text-[#B42318]">Could not load: {today.error}</p> : today.data.length === 0 ? (
          <p className="text-xs text-[#667085]">Nothing yet today.</p>
        ) : (
          <ul className="divide-y divide-[#F2F4F7] text-xs">
            {today.data.map((e) => (
              <li key={e.id} className="py-1.5 flex justify-between gap-2">
                <span><span className="font-mono">{e.raw_payload?.sku ?? '—'}</span> · {e.raw_payload?.reason ?? 'no reason'}</span>
                <span className="flex items-center gap-2 font-mono text-[#667085]">
                  <span className={e.undone ? 'line-through' : ''}>{num(e.quantity_delta) ?? '—'} · {formatAgo(e.business_timestamp)}</span>
                  {e.undone ? <span>undone</span> : mayUndo(e) && (
                    <button onClick={() => undo(e.id)} className="font-sans font-semibold text-[#175CD3] px-1.5 py-1">
                      {undoing === e.id ? 'Confirm undo' : 'Undo'}
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
