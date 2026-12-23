'use client';

// Adds a till connection. It starts in shadow mode: sales are read and checked,
// stock is not changed until it is switched to live on the connections screen.

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useStoreContext } from '@/hooks/useStoreContext';
import { supabase } from '@/lib/supabase';
import { Button } from '@/components/ui/Button';
import { POS_SYSTEMS, posSystem, posWebhookUrl } from '@/lib/pos';

const INPUT = 'w-full rounded-[6px] border border-[#D0D5DD] bg-white px-3 py-2 text-sm text-[#101828]';

export default function NewPosConnectionPage() {
  const { tenantId } = useStoreContext();
  const [stores, setStores] = useState<{ id: string; name: string }[]>([]);
  const [type, setType] = useState(POS_SYSTEMS[0].type);
  const [storeId, setStoreId] = useState('');
  const [name, setName] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ type: string; id: string } | null>(null);
  const system = posSystem(type)!;

  useEffect(() => {
    if (!tenantId) return;
    supabase.from('stores').select('id, name').eq('tenant_id', tenantId).order('name')
      .then(({ data }) => setStores(data ?? []));
  }, [tenantId]);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    const id = crypto.randomUUID();
    const columns: Record<string, string> = {};
    const config: Record<string, string> = { currency: 'EUR' };
    for (const field of system.fields) {
      const value = (values[field.key] ?? '').trim();
      if (!value) continue;
      if (field.column) columns[field.column] = value;
      else config[field.key] = value;
    }
    // Square signs the exact address it calls.
    if (type === 'square') config.notification_url = posWebhookUrl(type, id);

    const { error: insertError } = await supabase.from('pos_configurations').insert({
      id, tenant_id: tenantId, store_id: storeId, pos_type: type,
      pos_name: name.trim() || system.name, activation_mode: 'SHADOW', config, ...columns,
    });
    setSaving(false);
    if (insertError) {
      setError(/row-level security/i.test(insertError.message)
        ? 'Only an administrator can add a till connection.'
        : insertError.message);
      return;
    }
    setValues({});
    setSaved({ type, id });
  };

  if (saved) {
    const done = posSystem(saved.type)!;
    return (
      <div className="max-w-2xl mx-auto op-card bg-white p-6 space-y-3 text-sm text-[#344054]">
        <h1 className="text-xl font-semibold text-[#101828]">Connection saved in shadow mode</h1>
        <p>{done.steps}</p>
        {done.mode === 'push' ? (
          <p className="font-mono text-xs break-all bg-[#F9FAFB] border border-[#EAECF0] rounded-[6px] p-3">{posWebhookUrl(saved.type, saved.id)}</p>
        ) : (
          <p>Use “Fetch sales now” on the connections screen to try it.</p>
        )}
        <p>Stock does not change until you switch the connection to live.</p>
        <Link href="/admin/pos-connections" className="inline-block text-[#14706B] font-semibold">Go to connections</Link>
      </div>
    );
  }

  return (
    <form onSubmit={save} className="max-w-2xl mx-auto op-card bg-white p-6 space-y-4">
      <div>
        <h1 className="text-xl font-semibold text-[#101828]">Connect a till system</h1>
        <p className="text-xs text-[#475467] mt-1">Keys are stored on the server and cannot be read back.</p>
      </div>
      <label className="block text-xs font-semibold text-[#344054] space-y-1">
        <span>Till system</span>
        <select className={INPUT} value={type} onChange={(e) => { setType(e.target.value); setValues({}); }}>
          {POS_SYSTEMS.map((s) => <option key={s.type} value={s.type}>{s.name}</option>)}
        </select>
      </label>
      <label className="block text-xs font-semibold text-[#344054] space-y-1">
        <span>Store</span>
        <select className={INPUT} required value={storeId} onChange={(e) => setStoreId(e.target.value)}>
          <option value="">Choose a store</option>
          {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </label>
      <label className="block text-xs font-semibold text-[#344054] space-y-1">
        <span>Name</span>
        <input className={INPUT} value={name} onChange={(e) => setName(e.target.value)} placeholder={system.name} />
      </label>
      {system.fields.map((field) => (
        <label key={`${type}-${field.key}`} className="block text-xs font-semibold text-[#344054] space-y-1">
          <span>{field.label}</span>
          <input
            className={INPUT} required={field.required} type={field.secret ? 'password' : 'text'} autoComplete="off"
            value={values[field.key] ?? ''} onChange={(e) => setValues({ ...values, [field.key]: e.target.value })}
          />
          {field.hint && <span className="block font-normal text-[#667085]">{field.hint}</span>}
        </label>
      ))}
      <p className="text-xs text-[#475467]">{system.steps}</p>
      {error && <p className="text-xs text-red-700">{error}</p>}
      <Button type="submit" variant="primary" size="md" isLoading={saving}>Save connection</Button>
    </form>
  );
}
