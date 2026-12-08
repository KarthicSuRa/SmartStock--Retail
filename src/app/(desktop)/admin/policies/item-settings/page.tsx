'use client';

// /src/app/(desktop)/admin/policies/item-settings/page.tsx
// Replenishment settings per store x item (reorder_config), live from
// Supabase. Planners and administrators edit a row and save it; everyone else
// sees the table read-only. Each value is checked against the range the
// database column allows before it is sent, every save is audit-logged, and
// the row-level security from 0860 still decides what the server accepts.

import React, { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Plus, RotateCcw, Save, Search } from 'lucide-react';
import { PageHeader } from '@/components/domain/RoleGuard';
import { ErrorBanner, Loading, NoStore } from '@/components/ui/Live';
import { useToast } from '@/hooks/useToast';
import { useStoreContext } from '@/hooks/useStoreContext';
import { supabase } from '@/lib/supabase';
import { fetchAllRows, must, num, useLive } from '@/lib/live';
import { logActivity } from '@/lib/activity-log';

// Mirrors public.is_planner() in supabase/migrations/0860_admin_hardening_and_controls.sql.
// It only decides which controls are shown; the database enforces the write.
const PLANNER_ROLES = new Set([
  'store_manager', 'district_manager', 'regional_manager', 'buyer', 'supply_chain',
  'system_admin', 'tenant_admin', 'admin', 'integration_admin',
]);

const PAGE_SIZE = 50;

// Column defaults from 0200_reorder_config.sql and 0770_reorder_governance.sql.
const TABLE_DEFAULTS = {
  service_level_pct: 95,
  lead_time_days: 7,
  review_period_days: 7,
  lead_time_variability_pct: 20,
  auto_reorder: false,
  min_confidence_score: 70,
  auto_release_critical: false,
  disable_weather_factor: false,
  disable_holiday_factor: false,
  disable_promo_factor: false,
};

const CONFIG_COLUMNS = 'id, updated_at, material_id, service_level_pct, lead_time_days, review_period_days, lead_time_variability_pct, fixed_safety_stock, fixed_reorder_point, auto_reorder, auto_reorder_max_qty, min_confidence_score, auto_release_critical, disable_weather_factor, disable_holiday_factor, disable_promo_factor, material_master(sku, description, base_uom)';

interface MaterialRef { sku: string; description: string | null; base_uom: string | null }

interface ConfigRow {
  id: string;
  updated_at: string | null;
  material_id: string;
  service_level_pct: number | null;
  lead_time_days: number | null;
  review_period_days: number | null;
  lead_time_variability_pct: number | null;
  fixed_safety_stock: number | null;
  fixed_reorder_point: number | null;
  auto_reorder: boolean | null;
  auto_reorder_max_qty: number | null;
  min_confidence_score: number | null;
  auto_release_critical: boolean | null;
  disable_weather_factor: boolean | null;
  disable_holiday_factor: boolean | null;
  disable_promo_factor: boolean | null;
  material_master: MaterialRef | null;
}

interface MaterialHit { id: string; sku: string; description: string | null; base_uom: string | null }

type NumericField =
  | 'service_level_pct' | 'lead_time_days' | 'review_period_days' | 'lead_time_variability_pct'
  | 'fixed_safety_stock' | 'fixed_reorder_point' | 'auto_reorder_max_qty' | 'min_confidence_score';
type BoolField = 'auto_reorder' | 'auto_release_critical' | 'disable_weather_factor' | 'disable_holiday_factor' | 'disable_promo_factor';

interface NumRule { label: string; min: number; max: number; decimals: number; optional: boolean }

const NUM_RULES: Record<NumericField, NumRule> = {
  service_level_pct: { label: 'Service level (%)', min: 50, max: 99.9, decimals: 2, optional: false },
  lead_time_days: { label: 'Lead time (days)', min: 0, max: 365, decimals: 0, optional: false },
  review_period_days: { label: 'Review period (days)', min: 1, max: 90, decimals: 0, optional: false },
  lead_time_variability_pct: { label: 'Lead-time variability (%)', min: 0, max: 200, decimals: 2, optional: false },
  fixed_safety_stock: { label: 'Fixed safety stock', min: 0, max: 999999999, decimals: 3, optional: true },
  fixed_reorder_point: { label: 'Fixed reorder point', min: 0, max: 999999999, decimals: 3, optional: true },
  auto_reorder_max_qty: { label: 'Maximum automatic order quantity', min: 0, max: 999999999, decimals: 3, optional: true },
  min_confidence_score: { label: 'Minimum confidence score', min: 0, max: 100, decimals: 0, optional: false },
};

const NUMERIC_COLUMNS: { field: NumericField; head: string }[] = [
  { field: 'service_level_pct', head: 'Service level %' },
  { field: 'lead_time_days', head: 'Lead time (days)' },
  { field: 'review_period_days', head: 'Review (days)' },
  { field: 'lead_time_variability_pct', head: 'Lead-time var. %' },
  { field: 'fixed_safety_stock', head: 'Fixed safety stock' },
  { field: 'fixed_reorder_point', head: 'Fixed reorder point' },
  { field: 'auto_reorder_max_qty', head: 'Max auto order qty' },
  { field: 'min_confidence_score', head: 'Min confidence' },
];

const BOOL_COLUMNS: { field: BoolField; head: string }[] = [
  { field: 'auto_reorder', head: 'Auto reorder' },
  { field: 'auto_release_critical', head: 'Auto-release critical' },
  { field: 'disable_weather_factor', head: 'Ignore weather' },
  { field: 'disable_holiday_factor', head: 'Ignore holidays' },
  { field: 'disable_promo_factor', head: 'Ignore promotions' },
];

type Draft = Record<NumericField, string> & Record<BoolField, boolean>;

const str = (v: number | null): string => (v == null ? '' : String(v));

function toDraft(r: ConfigRow): Draft {
  return {
    service_level_pct: str(r.service_level_pct),
    lead_time_days: str(r.lead_time_days),
    review_period_days: str(r.review_period_days),
    lead_time_variability_pct: str(r.lead_time_variability_pct),
    fixed_safety_stock: str(r.fixed_safety_stock),
    fixed_reorder_point: str(r.fixed_reorder_point),
    auto_reorder_max_qty: str(r.auto_reorder_max_qty),
    min_confidence_score: str(r.min_confidence_score),
    auto_reorder: r.auto_reorder === true,
    auto_release_critical: r.auto_release_critical === true,
    disable_weather_factor: r.disable_weather_factor === true,
    disable_holiday_factor: r.disable_holiday_factor === true,
    disable_promo_factor: r.disable_promo_factor === true,
  };
}

/** Empty is allowed only for optional fields (null = use the dynamic calculation). */
function parseField(field: NumericField, raw: string): { value: number | null } | { error: string } {
  const rule = NUM_RULES[field];
  const text = raw.trim();
  if (text === '') return rule.optional ? { value: null } : { error: `${rule.label} is required.` };
  const pattern = rule.decimals === 0 ? /^\d+$/ : new RegExp(`^\\d+(\\.\\d{1,${rule.decimals}})?$`);
  if (!pattern.test(text)) {
    return { error: rule.decimals === 0
      ? `${rule.label} must be a whole number.`
      : `${rule.label} must be a non-negative number with at most ${rule.decimals} decimal places.` };
  }
  const value = Number(text);
  if (value < rule.min || value > rule.max) return { error: `${rule.label} must be between ${rule.min} and ${rule.max}.` };
  return { value };
}

function buildPayload(d: Draft): { ok: true; payload: Record<string, number | boolean | null> } | { ok: false; error: string } {
  const payload: Record<string, number | boolean | null> = {};
  for (const field of Object.keys(NUM_RULES) as NumericField[]) {
    const parsed = parseField(field, d[field]);
    if ('error' in parsed) return { ok: false, error: parsed.error };
    payload[field] = parsed.value;
  }
  for (const { field } of BOOL_COLUMNS) payload[field] = d[field];
  return { ok: true, payload };
}

function normalize(r: Record<string, any>): ConfigRow {
  const mm = Array.isArray(r.material_master) ? r.material_master[0] : r.material_master;
  return {
    id: r.id,
    updated_at: r.updated_at ?? null,
    material_id: r.material_id,
    service_level_pct: num(r.service_level_pct),
    lead_time_days: num(r.lead_time_days),
    review_period_days: num(r.review_period_days),
    lead_time_variability_pct: num(r.lead_time_variability_pct),
    fixed_safety_stock: num(r.fixed_safety_stock),
    fixed_reorder_point: num(r.fixed_reorder_point),
    auto_reorder: r.auto_reorder ?? null,
    auto_reorder_max_qty: num(r.auto_reorder_max_qty),
    min_confidence_score: num(r.min_confidence_score),
    auto_release_critical: r.auto_release_critical ?? null,
    disable_weather_factor: r.disable_weather_factor ?? null,
    disable_holiday_factor: r.disable_holiday_factor ?? null,
    disable_promo_factor: r.disable_promo_factor ?? null,
    material_master: mm ? { sku: mm.sku, description: mm.description ?? null, base_uom: mm.base_uom ?? null } : null,
  };
}

export default function ItemSettingsPage() {
  const { tenantId, activeStoreId, setActiveStoreId, availableStores, activeStoreName, verifiedRole } = useStoreContext();
  const { toast } = useToast();
  const canEdit = Boolean(verifiedRole && PLANNER_ROLES.has(verifiedRole));
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [adding, setAdding] = useState(false);

  const data = useLive(async () => {
    if (!activeStoreId) return [] as ConfigRow[];
    const rows = await fetchAllRows<Record<string, any>>((from, to) =>
      supabase.from('reorder_config').select(CONFIG_COLUMNS).eq('store_id', activeStoreId).order('id').range(from, to) as any, 100_000);
    return rows.map(normalize);
  }, [activeStoreId], [] as ConfigRow[], Boolean(tenantId && activeStoreId));

  const rows = data.data;
  const storeLabel = activeStoreName ?? activeStoreId ?? '';

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) =>
      (r.material_master?.sku ?? '').toLowerCase().includes(q) ||
      (r.material_master?.description ?? '').toLowerCase().includes(q));
  }, [rows, search]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const current = Math.min(page, pageCount - 1);
  const visible = filtered.slice(current * PAGE_SIZE, current * PAGE_SIZE + PAGE_SIZE);
  const existingIds = useMemo(() => new Set(rows.map((r) => r.material_id)), [rows]);

  const onSaved = (message: string) => {
    toast({ type: 'success', title: 'Saved', description: message });
    data.refresh();
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Item Replenishment Settings"
        subtitle="The ordering rules for each item in one store. Planners and administrators can edit them; everyone else sees them read-only."
        actions={<Link href="/admin/policies" className="inline-flex items-center px-3 h-8 rounded-lg border border-[#D0D5DD] text-xs font-semibold">Back to policies</Link>}
      />

      {availableStores.length === 0 ? <NoStore /> : (
        <>
          <div className="op-card bg-white p-4 flex flex-col md:flex-row md:items-end gap-3">
            <label className="flex flex-col gap-1 text-[11px] font-semibold uppercase tracking-wide text-[#667085]">
              Store
              <select
                value={activeStoreId ?? ''}
                onChange={(e) => { setActiveStoreId(e.target.value); setPage(0); setAdding(false); }}
                className="h-9 px-3 border border-[#D0D5DD] rounded-lg text-xs normal-case tracking-normal text-[#101828] bg-white min-w-[220px]"
              >
                {!activeStoreId && <option value="">Choose a store</option>}
                {availableStores.map((s) => <option key={s.store_id} value={s.store_id}>{s.store_name ?? s.store_id}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[11px] font-semibold uppercase tracking-wide text-[#667085] flex-1">
              Search SKU or description
              <span className="relative">
                <Search className="w-3.5 h-3.5 absolute start-3 top-1/2 -translate-y-1/2 text-[#667085]" />
                <input
                  value={search}
                  onChange={(e) => { setSearch(e.target.value); setPage(0); }}
                  placeholder="Search this store's items"
                  className="w-full h-9 ps-8 pe-3 border border-[#D0D5DD] rounded-lg text-xs normal-case tracking-normal text-[#101828]"
                />
              </span>
            </label>
            {canEdit && activeStoreId && (
              <button
                onClick={() => setAdding((v) => !v)}
                className="inline-flex items-center justify-center gap-1 px-3 h-9 rounded-lg bg-[#14706B] text-white text-xs font-semibold"
              >
                <Plus className="w-3.5 h-3.5" /> {adding ? 'Close' : 'Add item'}
              </button>
            )}
          </div>

          {!canEdit && <p className="text-[11px] text-[#667085]">Read-only: only planners and administrators can change item settings.</p>}
          {adding && canEdit && activeStoreId && tenantId && (
            <AddItemPanel
              tenantId={tenantId}
              storeId={activeStoreId}
              storeLabel={storeLabel}
              existingIds={existingIds}
              onAdded={(message) => { onSaved(message); }}
            />
          )}

          <ErrorBanner error={data.error} onRetry={data.refresh} />

          {!activeStoreId ? (
            <div className="op-card bg-white p-5 text-xs text-[#667085]">Choose a store to see its item settings.</div>
          ) : data.loading && rows.length === 0 ? <Loading /> : rows.length === 0 ? (
            <div className="op-card bg-white p-5 text-xs text-[#667085]">
              No item has settings in {storeLabel} yet. Settings are created when an item gets a stock baseline; {canEdit ? 'you can add one with “Add item”.' : 'a planner can add one.'}
            </div>
          ) : (
            <div className="op-card bg-white overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-[#F9FAFB] text-[#667085] border-b border-[#EAECF0]">
                      <th className="py-2 px-3 text-start font-semibold whitespace-nowrap">Item</th>
                      {NUMERIC_COLUMNS.map((c) => <th key={c.field} className="py-2 px-3 text-end font-semibold whitespace-nowrap">{c.head}</th>)}
                      {BOOL_COLUMNS.map((c) => <th key={c.field} className="py-2 px-3 text-center font-semibold whitespace-nowrap">{c.head}</th>)}
                      <th className="py-2 px-3 text-end font-semibold">Save</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EAECF0]">
                    {visible.map((row) => (
                      <ItemRow key={row.id} row={row} canEdit={canEdit} storeLabel={storeLabel} onSaved={onSaved} />
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="flex items-center justify-between gap-3 px-4 py-2 border-t border-[#EAECF0] text-[11px] text-[#667085]">
                <span>
                  {filtered.length === 0 ? 'No items match the search' : `Showing ${current * PAGE_SIZE + 1}–${Math.min(filtered.length, current * PAGE_SIZE + PAGE_SIZE)} of ${filtered.length}`}
                </span>
                <div className="flex gap-2">
                  <button disabled={current === 0} onClick={() => setPage(current - 1)} className="px-3 h-7 rounded-lg border border-[#D0D5DD] font-semibold disabled:opacity-40">Previous</button>
                  <button disabled={current >= pageCount - 1} onClick={() => setPage(current + 1)} className="px-3 h-7 rounded-lg border border-[#D0D5DD] font-semibold disabled:opacity-40">Next</button>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function ItemRow({ row, canEdit, storeLabel, onSaved }: { row: ConfigRow; canEdit: boolean; storeLabel: string; onSaved: (message: string) => void }) {
  // Keyed on the saved version, so a refresh after saving another row does not
  // discard this row's unsaved edits.
  const original = useMemo(() => toDraft(row), [row.id, row.updated_at]); // eslint-disable-line react-hooks/exhaustive-deps
  const [draft, setDraft] = useState<Draft>(original);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => { setDraft(original); setError(null); }, [original]);

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const changed = (Object.keys(draft) as (keyof Draft)[]).filter((k) => draft[k] !== original[k]);
  const dirty = changed.length > 0;
  const sku = row.material_master?.sku ?? row.material_id;
  const entity = `${sku} @ ${storeLabel}`;

  const save = async () => {
    const parsed = buildPayload(draft);
    if (parsed.ok === false) { setError(parsed.error); return; }
    setSaving(true);
    setError(null);
    const { data, error: e } = await supabase
      .from('reorder_config')
      .update({ ...parsed.payload, updated_at: new Date().toISOString() })
      .eq('id', row.id)
      .select('id');
    setSaving(false);
    if (e) {
      setError(e.message);
      logActivity({ module: 'procurement', action: 'update_replenishment_settings', entity, status: 'error', ref: row.id, message: e.message });
      return;
    }
    if (!data || data.length === 0) {
      const msg = 'Not saved: this row is not writable for your role.';
      setError(msg);
      logActivity({ module: 'procurement', action: 'update_replenishment_settings', entity, status: 'error', ref: row.id, message: msg });
      return;
    }
    logActivity({ module: 'procurement', action: 'update_replenishment_settings', entity, status: 'success', ref: row.id, message: `Changed: ${changed.join(', ')}` });
    onSaved(`${sku} saved.`);
  };

  const inputClass = 'w-24 h-7 px-2 border border-[#D0D5DD] rounded-md text-xs font-mono text-end disabled:bg-[#F9FAFB] disabled:text-[#667085]';
  const disabled = !canEdit || saving;

  return (
    <>
      <tr className={dirty ? 'bg-[#FFFAEB]' : ''}>
        <td className="py-2 px-3 align-top min-w-[200px]">
          <div className="font-mono font-semibold text-[#101828]">{sku}</div>
          <div className="text-[11px] text-[#667085] truncate max-w-[260px]">{row.material_master?.description ?? '—'}{row.material_master?.base_uom ? ` · ${row.material_master.base_uom}` : ''}</div>
        </td>
        {NUMERIC_COLUMNS.map((c) => (
          <td key={c.field} className="py-2 px-3 text-end align-top">
            <input
              type="text"
              inputMode="decimal"
              aria-label={`${c.head} for ${sku}`}
              value={draft[c.field]}
              disabled={disabled}
              onChange={(e) => set(c.field, e.target.value)}
              className={inputClass}
            />
          </td>
        ))}
        {BOOL_COLUMNS.map((c) => (
          <td key={c.field} className="py-2 px-3 text-center align-top">
            <input
              type="checkbox"
              aria-label={`${c.head} for ${sku}`}
              checked={draft[c.field]}
              disabled={disabled}
              onChange={(e) => set(c.field, e.target.checked)}
              className="w-4 h-4 accent-[#14706B]"
            />
          </td>
        ))}
        <td className="py-2 px-3 text-end align-top whitespace-nowrap">
          {canEdit && (
            <div className="flex justify-end gap-1.5">
              <button
                onClick={() => { setDraft(original); setError(null); }}
                disabled={!dirty || saving}
                title="Discard changes"
                className="inline-flex items-center justify-center w-8 h-8 rounded-lg border border-[#D0D5DD] disabled:opacity-40"
              >
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={save}
                disabled={!dirty || saving}
                className="inline-flex items-center gap-1 px-3 h-8 rounded-lg bg-[#14706B] text-white text-xs font-semibold disabled:opacity-40"
              >
                <Save className="w-3.5 h-3.5" /> {saving ? 'Saving…' : 'Save'}
              </button>
            </div>
          )}
        </td>
      </tr>
      {error && (
        <tr>
          <td colSpan={NUMERIC_COLUMNS.length + BOOL_COLUMNS.length + 2} className="px-3 pb-2">
            <p role="alert" className="text-xs text-[#B42318]">{error}</p>
          </td>
        </tr>
      )}
    </>
  );
}

function AddItemPanel({ tenantId, storeId, storeLabel, existingIds, onAdded }: {
  tenantId: string;
  storeId: string;
  storeLabel: string;
  existingIds: Set<string>;
  onAdded: (message: string) => void;
}) {
  const [term, setTerm] = useState('');
  const [hits, setHits] = useState<MaterialHit[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const search = async () => {
    const text = term.trim();
    if (text.length < 2) { setError('Type at least 2 characters of a SKU or description.'); return; }
    // PostgREST's or() filter treats commas and parentheses as syntax.
    const safe = text.replace(/[(),]/g, ' ');
    setBusy(true);
    setError(null);
    try {
      const found = must(await supabase
        .from('material_master')
        .select('id, sku, description, base_uom')
        .eq('is_active', true)
        .or(`sku.ilike.%${safe}%,description.ilike.%${safe}%`)
        .order('sku')
        .limit(50)) as MaterialHit[];
      setHits(found.filter((m) => !existingIds.has(m.id)));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const add = async (m: MaterialHit) => {
    setBusy(true);
    setError(null);
    const { error: e } = await supabase.from('reorder_config').insert({ tenant_id: tenantId, store_id: storeId, material_id: m.id, ...TABLE_DEFAULTS });
    setBusy(false);
    const entity = `${m.sku} @ ${storeLabel}`;
    if (e) {
      setError(e.message);
      logActivity({ module: 'procurement', action: 'add_replenishment_settings', entity, status: 'error', ref: m.id, message: e.message });
      return;
    }
    logActivity({ module: 'procurement', action: 'add_replenishment_settings', entity, status: 'success', ref: m.id });
    setHits((prev) => (prev ?? []).filter((x) => x.id !== m.id));
    onAdded(`${m.sku} added with the standard settings.`);
  };

  return (
    <div className="op-card bg-white p-4 space-y-3">
      <div className="flex flex-col md:flex-row gap-2">
        <input
          value={term}
          onChange={(e) => setTerm(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') void search(); }}
          placeholder="SKU or description of an item without settings here"
          className="flex-1 h-9 px-3 border border-[#D0D5DD] rounded-lg text-xs"
        />
        <button onClick={search} disabled={busy} className="px-3 h-9 rounded-lg border border-[#D0D5DD] text-xs font-semibold disabled:opacity-40">Search</button>
      </div>
      <ErrorBanner error={error} />
      {hits && hits.length === 0 && <p className="text-xs text-[#667085]">No active item without settings in this store matches.</p>}
      {hits && hits.length > 0 && (
        <ul className="divide-y divide-[#EAECF0] border border-[#EAECF0] rounded-lg">
          {hits.map((m) => (
            <li key={m.id} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
              <span>
                <span className="font-mono font-semibold text-[#101828]">{m.sku}</span>{' '}
                <span className="text-[#667085]">{m.description ?? ''}{m.base_uom ? ` · ${m.base_uom}` : ''}</span>
              </span>
              <button onClick={() => add(m)} disabled={busy} className="inline-flex items-center gap-1 px-3 h-7 rounded-lg bg-[#14706B] text-white font-semibold disabled:opacity-40">
                <Plus className="w-3.5 h-3.5" /> Add
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
