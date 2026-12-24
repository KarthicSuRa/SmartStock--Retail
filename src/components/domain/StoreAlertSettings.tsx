'use client';

// Opening hours per store (used to notice a silent till sooner) and who gets
// warning emails. Administrators only; row-level security enforces it.

import React, { useEffect, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';
import { DAYS, toOpeningHours, toRecipients, type OpeningHours } from '@/lib/store-settings';
import { Button } from '@/components/ui/Button';

const BLANK = DAYS.map(() => ({ open: '', close: '' }));

export function StoreAlertSettings({ stores }: { stores: { id: string; name: string }[] }) {
  const { tenantId } = useStoreContext();
  const [storeId, setStoreId] = useState('');
  const [rows, setRows] = useState(BLANK);
  const [emails, setEmails] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const chosen = storeId || stores[0]?.id || '';

  useEffect(() => {
    if (!chosen) return;
    supabase.from('stores').select('opening_hours').eq('id', chosen).maybeSingle().then(({ data }) => {
      const hours = (data?.opening_hours ?? {}) as OpeningHours;
      setRows(DAYS.map((_, i) => ({ open: hours[String(i + 1)]?.[0] ?? '', close: hours[String(i + 1)]?.[1] ?? '' })));
    });
  }, [chosen]);

  useEffect(() => {
    supabase.from('alert_settings').select('recipients').maybeSingle()
      .then(({ data }) => setEmails((data?.recipients ?? []).join(', ')));
  }, [tenantId]);

  const saveHours = async () => {
    const parsed = toOpeningHours(rows);
    if ('error' in parsed) return setMessage({ ok: false, text: parsed.error });
    const { data, error } = await supabase.from('stores').update({ opening_hours: parsed.hours }).eq('id', chosen).select('id');
    setMessage(error || !data?.length ? { ok: false, text: error?.message ?? 'Not saved: your role cannot change stores.' } : { ok: true, text: 'Opening hours saved.' });
  };

  const saveEmails = async () => {
    const parsed = toRecipients(emails);
    if ('error' in parsed) return setMessage({ ok: false, text: parsed.error });
    const { error } = await supabase.from('alert_settings').upsert({ tenant_id: tenantId, recipients: parsed.recipients });
    setMessage(error ? { ok: false, text: error.message } : { ok: true, text: 'Recipients saved.' });
  };

  if (!stores.length) return null;
  return (
    <div className="op-card bg-white p-5 grid gap-6 md:grid-cols-2 text-xs">
      <div className="space-y-2">
        <h2 className="text-sm font-bold text-[#101828]">Opening hours</h2>
        <select value={chosen} onChange={(e) => setStoreId(e.target.value)} className="w-full border border-[#D0D5DD] rounded px-2 py-1.5" aria-label="Store">
          {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        {DAYS.map((day, i) => (
          <div key={day} className="flex items-center gap-2">
            <span className="w-24">{day}</span>
            {(['open', 'close'] as const).map((k) => (
              <input key={k} type="time" aria-label={`${day} ${k}`} value={rows[i][k]} className="border border-[#D0D5DD] rounded px-2 py-1"
                onChange={(e) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: e.target.value } : r)))} />
            ))}
          </div>
        ))}
        <p className="text-[#667085]">Leave a day empty if the store is closed.</p>
        <Button size="sm" onClick={saveHours}>Save hours</Button>
      </div>
      <div className="space-y-2">
        <h2 className="text-sm font-bold text-[#101828]">Warning emails</h2>
        <textarea value={emails} onChange={(e) => setEmails(e.target.value)} rows={3} aria-label="Recipients" placeholder="name@company.nl, …"
          className="w-full border border-[#D0D5DD] rounded px-2 py-1.5" />
        <p className="text-[#667085]">Each new warning is sent once. Sending also needs an email service key in the database settings.</p>
        <Button size="sm" onClick={saveEmails}>Save recipients</Button>
        {message && <p role="status" className={message.ok ? 'text-[#067647]' : 'text-[#B42318]'}>{message.text}</p>}
      </div>
    </div>
  );
}
