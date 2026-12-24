'use client';

// /src/components/domain/MasterTable.tsx
// Live, editable view of one tenant master-data table (company codes, buyers,
// storage locations, merchandise categories, ...). Reads through RLS; adds,
// edits and deletes are allowed by the server for administrators only (0850),
// and refusals are shown as they come back. Every change is audit-logged.

import { translateString } from '@/i18n/runtime';
import React, { useState } from 'react';
import { Pencil, Plus, Trash2, X, Check } from 'lucide-react';
import { supabase } from '@/lib/supabase';
import { must, useLive } from '@/lib/live';
import { logActivity } from '@/lib/activity-log';
import { useStoreContext } from '@/hooks/useStoreContext';
import { ErrorBanner, Loading } from '@/components/ui/Live';

export interface MasterColumn {
  key: string;
  label: string;
  type?: 'text' | 'number' | 'bool' | 'tags';
  /** Fixed choices (renders a select). An empty string option means "none". */
  options?: { value: string; label: string }[];
  required?: boolean;
  /** Part of the primary key: cannot be changed after the row exists. */
  pk?: boolean;
  placeholder?: string;
  /** Set by the database (e.g. a UUID id): shown, never typed. */
  generated?: boolean;
}

type Row = Record<string, any>;

export function MasterTable({ title, description, table, columns, canEdit, module, orderBy, onChanged, filter }: {
  title: string;
  description?: string;
  table: string;
  columns: MasterColumn[];
  canEdit: boolean;
  module: string;
  orderBy?: string;
  onChanged?: () => void;
  /** Only rows matching these column values (also set on new rows). */
  filter?: Record<string, string>;
}) {
  const { tenantId } = useStoreContext();
  const [editing, setEditing] = useState<{ original: Row | null; values: Row } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pks = columns.filter((c) => c.pk).map((c) => c.key);
  const filterKey = JSON.stringify(filter ?? {});

  const rows = useLive(async () => {
    let q = supabase.from(table).select(columns.map((c) => c.key).join(', ')).order(orderBy ?? pks[0] ?? columns[0].key);
    for (const [k, v] of Object.entries(filter ?? {})) q = q.eq(k, v);
    return must(await q.limit(2000)) as unknown as Row[];
  }, [table, filterKey], [] as Row[], Boolean(tenantId));

  const label = (r: Row) => pks.map((k) => r[k]).join(' / ') || String(r[columns[0].key] ?? '');
  const show = (c: MasterColumn, v: any) => {
    if (v == null || v === '') return '—';
    if (c.type === 'bool') return v ? 'Yes' : 'No';
    if (c.type === 'tags') return Array.isArray(v) ? v.join(', ') : String(v);
    return c.options?.find((o) => o.value === String(v))?.label ?? String(v);
  };

  const toDb = (c: MasterColumn, v: any) => {
    if (c.type === 'bool') return Boolean(v);
    if (c.type === 'number') return v === '' || v == null ? null : Number(v);
    if (c.type === 'tags') return String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return v === '' || v == null ? null : String(v).trim();
  };

  const save = async () => {
    if (!editing || !tenantId) return;
    const missing = columns.find((c) => !c.generated && (c.required || c.pk) && (editing.values[c.key] == null || String(editing.values[c.key]).trim() === ''));
    if (missing) { setError(`${missing.label} is required.`); return; }
    const payload: Row = { tenant_id: tenantId, ...(filter ?? {}) };
    for (const c of columns) if (!c.generated) payload[c.key] = toDb(c, editing.values[c.key]);
    setBusy(true);
    setError(null);
    let res;
    if (editing.original) {
      let q = supabase.from(table).update(payload);
      for (const k of pks) q = q.eq(k, editing.original[k]);
      res = await q.select(pks.join(','));
    } else {
      res = await supabase.from(table).insert(payload).select(pks.join(','));
    }
    setBusy(false);
    if (res.error) { setError(res.error.message); return; }
    if (!res.data || res.data.length === 0) { setError('Not saved: only an administrator can change master data.'); return; }
    logActivity({ module, action: `${title}: ${editing.original ? 'updated' : 'created'}`, entity: label(payload), status: 'success' });
    setEditing(null);
    rows.refresh();
    onChanged?.();
  };

  const remove = async (r: Row) => {
    if (!window.confirm(translateString(`Delete ${label(r)}?`))) return;
    let q = supabase.from(table).delete();
    for (const k of pks) q = q.eq(k, r[k]);
    const { data, error: e } = await q.select(pks.join(','));
    if (e) { setError(e.code === '23503' ? `${label(r)} is still used elsewhere; reassign those records first.` : e.message); return; }
    if (!data || data.length === 0) { setError('Not deleted: only an administrator can change master data.'); return; }
    logActivity({ module, action: `${title}: deleted`, entity: label(r), status: 'success' });
    rows.refresh();
    onChanged?.();
  };

  const input = (c: MasterColumn) => {
    const v = editing!.values[c.key];
    const set = (val: any) => setEditing((e) => e && { ...e, values: { ...e.values, [c.key]: val } });
    if (c.generated) return <span className="font-mono text-[#667085]">{v ? String(v).slice(0, 8) : 'auto'}</span>;
    const locked = Boolean(c.pk && editing!.original);
    const cls = 'w-full px-2 py-1 border border-[#D0D5DD] rounded text-xs bg-white disabled:bg-[#F9FAFB]';
    if (c.type === 'bool') return <input type="checkbox" checked={Boolean(v)} onChange={(e) => set(e.target.checked)} />;
    if (c.options) return (
      <select value={v ?? ''} disabled={locked} onChange={(e) => set(e.target.value)} className={cls}>
        {!c.required && !c.pk && <option value="">—</option>}
        {(c.required || c.pk) && v == null && <option value="">Choose…</option>}
        {c.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    );
    return <input value={c.type === 'tags' && Array.isArray(v) ? v.join(', ') : v ?? ''} disabled={locked} type={c.type === 'number' ? 'number' : 'text'} placeholder={c.placeholder}
      onChange={(e) => set(e.target.value)} className={cls} />;
  };

  return (
    <div className="op-card bg-white overflow-hidden">
      <div className="p-3 border-b border-[#EAECF0] flex items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold text-[#101828] ">{title} <span className="font-mono text-[#667085] normal-case">({rows.data.length})</span></h3>
          {description && <p className="text-2xs text-[#667085]">{description}</p>}
        </div>
        {canEdit && !editing && (
          <button onClick={() => { setError(null); setEditing({ original: null, values: Object.fromEntries(columns.map((c) => [c.key, c.type === 'bool' ? true : ''])) }); }}
            className="inline-flex items-center gap-1 px-2 h-7 rounded border border-[#D0D5DD] text-xs font-semibold text-[#344054]"><Plus className="w-3.5 h-3.5" /> Add</button>
        )}
      </div>
      {(error || rows.error) && <div className="p-2"><ErrorBanner error={error ?? rows.error} /></div>}
      {rows.loading && rows.data.length === 0 ? <Loading /> : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="bg-[#F9FAFB] text-[#667085] border-b border-[#EAECF0]">
                {columns.map((c) => <th key={c.key} className="py-2 px-3 text-start font-semibold whitespace-nowrap">{c.label}</th>)}
                {canEdit && <th className="py-2 px-3 w-20" />}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EAECF0]">
              {editing && !editing.original && (
                <tr className="bg-[#F0F9F8]">
                  {columns.map((c) => <td key={c.key} className="py-1.5 px-3">{input(c)}</td>)}
                  <td className="py-1.5 px-3 whitespace-nowrap">
                    <button onClick={save} disabled={busy} aria-label="Save"><Check className="w-4 h-4 text-[#067647]" /></button>
                    <button onClick={() => setEditing(null)} aria-label="Cancel" className="ms-2"><X className="w-4 h-4 text-[#667085]" /></button>
                  </td>
                </tr>
              )}
              {rows.data.map((r) => {
                const isEditing = editing?.original === r;
                return (
                  <tr key={label(r)} className={isEditing ? 'bg-[#F0F9F8]' : ''}>
                    {columns.map((c) => <td key={c.key} className={`py-2 px-3 ${c.pk ? 'font-mono font-semibold text-[#101828]' : 'text-[#475467]'}`}>{isEditing ? input(c) : c.generated ? String(r[c.key] ?? '').slice(0, 8) : show(c, r[c.key])}</td>)}
                    {canEdit && (
                      <td className="py-2 px-3 whitespace-nowrap text-end">
                        {isEditing ? (
                          <>
                            <button onClick={save} disabled={busy} aria-label="Save"><Check className="w-4 h-4 text-[#067647]" /></button>
                            <button onClick={() => setEditing(null)} aria-label="Cancel" className="ms-2"><X className="w-4 h-4 text-[#667085]" /></button>
                          </>
                        ) : (
                          <>
                            <button onClick={() => { setError(null); setEditing({ original: r, values: { ...r } }); }} aria-label={`Edit ${label(r)}`}><Pencil className="w-3.5 h-3.5 text-[#475467]" /></button>
                            <button onClick={() => remove(r)} aria-label={`Delete ${label(r)}`} className="ms-2"><Trash2 className="w-3.5 h-3.5 text-[#B42318]" /></button>
                          </>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
              {rows.data.length === 0 && !editing && <tr><td colSpan={columns.length + 1} className="py-6 text-center text-[#667085]">None yet.{canEdit ? ' Use Add to create the first one.' : ''}</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
