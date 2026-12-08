'use client';

// /src/app/(desktop)/admin/categories/page.tsx
// Merchandise category hierarchy (Department → Category → MC, SAP MATKL /
// WWGHA), live from merchandise_categories, with SKU counts, stock value and
// demand rolled up from v_inventory_planning (material_group = MC code).
// Administrators maintain the hierarchy and buyer ownership.

import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, FolderTree } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { ExportMenu } from '@/components/ui/ExportMenu';
import { BarChart } from '@/components/ui/Charts';
import { PageHeader, ReadOnlyBanner, RoleGuard } from '@/components/domain/RoleGuard';
import { MasterTable } from '@/components/domain/MasterTable';
import { ErrorBanner, Loading } from '@/components/ui/Live';
import { useAuthorization } from '@/lib/roles';
import { supabase } from '@/lib/supabase';
import { fetchPlanning, must, useLive } from '@/lib/live';
import { useStoreContext } from '@/hooks/useStoreContext';

const ADMINS = new Set(['system_admin', 'tenant_admin', 'admin', 'integration_admin']);
const eur = (n: number) => `€${Math.round(n).toLocaleString()}`;

interface Node { code: string; name: string; level: string; parent_code: string | null; buyer_code: string | null; temp_zone: string | null; is_perishable: boolean | null; is_active: boolean | null }
interface Roll { skus: number; value: number; demand: number; out: number }

export default function CategoriesPage() {
  return (
    <RoleGuard module="categories">
      <CategoriesInner />
    </RoleGuard>
  );
}

function CategoriesInner() {
  const { canEdit: matrixEdit } = useAuthorization('categories');
  const { tenantId, verifiedRole } = useStoreContext();
  const canEdit = matrixEdit && Boolean(verifiedRole && ADMINS.has(verifiedRole));
  const [version, setVersion] = useState(0);
  const [open, setOpen] = useState<Record<string, boolean>>({});

  const data = useLive(async () => {
    const [nodes, buyers, planning] = await Promise.all([
      supabase.from('merchandise_categories').select('code, name, level, parent_code, buyer_code, temp_zone, is_perishable, is_active').order('code'),
      supabase.from('buyers').select('code, name').order('code'),
      fetchPlanning(null),
    ]);
    const byGroup = new Map<string, Roll>();
    for (const p of planning) {
      const g = p.material_group ?? '';
      const e = byGroup.get(g) ?? { skus: 0, value: 0, demand: 0, out: 0 };
      e.skus += 1;
      e.value += Math.max(0, p.on_hand_qty ?? 0) * (p.unit_cost ?? 0);
      e.demand += (p.forecast_velocity_daily ?? 0) * (p.unit_cost ?? 0);
      if ((p.available_qty ?? 0) <= 0) e.out += 1;
      byGroup.set(g, e);
    }
    return { nodes: must(nodes) as Node[], buyers: must(buyers) as { code: string; name: string }[], byGroup };
  }, [version], { nodes: [] as Node[], buyers: [] as { code: string; name: string }[], byGroup: new Map<string, Roll>() }, Boolean(tenantId));

  const { nodes, buyers, byGroup } = data.data;

  // Roll MC figures up to their category and department.
  const rollup = useMemo(() => {
    const r = new Map<string, Roll>();
    const parent = new Map(nodes.map((n) => [n.code, n.parent_code]));
    for (const n of nodes.filter((x) => x.level === 'Merchandise Category')) {
      const m = byGroup.get(n.code);
      if (!m) continue;
      let code: string | null | undefined = n.code;
      while (code) {
        const e = r.get(code) ?? { skus: 0, value: 0, demand: 0, out: 0 };
        e.skus += m.skus; e.value += m.value; e.demand += m.demand; e.out += m.out;
        r.set(code, e);
        code = parent.get(code);
      }
    }
    return r;
  }, [nodes, byGroup]);

  const known = new Set(nodes.map((n) => n.code));
  const unmapped = Array.from(byGroup.entries()).filter(([g]) => !known.has(g)).sort((a, b) => b[1].skus - a[1].skus);
  const children = (code: string | null) => nodes.filter((n) => (n.parent_code ?? null) === code);
  const buyerName = (c: string | null) => (c ? buyers.find((b) => b.code === c)?.name ?? c : '—');
  const mcs = nodes.filter((n) => n.level === 'Merchandise Category');
  const topDemand = mcs.map((n) => ({ n, r: byGroup.get(n.code) })).filter((x) => x.r).sort((a, b) => b.r!.demand - a.r!.demand).slice(0, 10);

  const renderNode = (n: Node, depth: number): React.ReactNode => {
    const kids = children(n.code);
    const r = rollup.get(n.code);
    const isOpen = open[n.code] ?? depth === 0;
    return (
      <React.Fragment key={n.code}>
        <tr className={n.is_active === false ? 'opacity-50' : ''}>
          <td className="py-1.5 px-3" style={{ paddingInlineStart: 12 + depth * 18 }}>
            {kids.length > 0 ? (
              <button onClick={() => setOpen((o) => ({ ...o, [n.code]: !isOpen }))} className="inline-flex items-center gap-1 font-semibold text-[#101828]">
                {isOpen ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}<span className="font-mono text-[#667085]">{n.code}</span> {n.name}
              </button>
            ) : <span className="ps-4"><span className="font-mono text-[#667085]">{n.code}</span> {n.name}</span>}
          </td>
          <td className="py-1.5 px-3 text-[#475467]">{n.level}</td>
          <td className="py-1.5 px-3 text-[#475467]">{buyerName(n.buyer_code)}</td>
          <td className="py-1.5 px-3 text-end font-mono">{r?.skus ?? 0}</td>
          <td className="py-1.5 px-3 text-end font-mono">{r ? eur(r.value) : '—'}</td>
          <td className="py-1.5 px-3 text-end font-mono">{r ? eur(r.demand) : '—'}</td>
          <td className="py-1.5 px-3 text-end font-mono">{r && r.demand > 0 ? (r.value / r.demand).toFixed(1) : '—'}</td>
          <td className="py-1.5 px-3 text-end font-mono">{r?.out ?? 0}</td>
        </tr>
        {isOpen && kids.map((k) => renderNode(k, depth + 1))}
      </React.Fragment>
    );
  };

  const exportRows = nodes.map((n) => ({ ...n, ...(rollup.get(n.code) ?? { skus: 0, value: 0, demand: 0, out: 0 }) }));

  return (
    <div className="space-y-5">
      <PageHeader
        title="Category / MC Grouping"
        subtitle="Merchandise category hierarchy with buyer ownership. SKU counts, stock value and demand come from live stock (at cost)."
        badge={<Badge status="healthy" size="sm">{mcs.length} merchandise categories</Badge>}
        actions={<ExportMenu title="Merchandise categories" module="categories" rows={exportRows}
          columns={[{ header: 'Code', value: (n) => n.code }, { header: 'Name', value: (n) => n.name }, { header: 'Level', value: (n) => n.level }, { header: 'Parent', value: (n) => n.parent_code ?? '' }, { header: 'Buyer', value: (n) => n.buyer_code ?? '' }, { header: 'SKUs', value: (n) => n.skus }, { header: 'Stock value at cost (EUR)', value: (n) => Math.round(n.value) }, { header: 'Daily demand at cost (EUR)', value: (n) => Math.round(n.demand) }, { header: 'Out of stock', value: (n) => n.out }]} />}
      />
      <ReadOnlyBanner module="categories" />
      <ErrorBanner error={data.error} onRetry={data.refresh} />

      {data.loading && nodes.length === 0 ? <Loading /> : (
        <>
          {topDemand.length > 0 && (
            <div className="op-card bg-white p-4">
              <h3 className="text-[11px] font-semibold text-[#475467] mb-1">Top merchandise categories by daily demand (EUR at cost)</h3>
              <BarChart ariaLabel="Merchandise categories by daily demand" labels={topDemand.map((x) => x.n.name)} series={[{ name: 'Daily demand', values: topDemand.map((x) => Math.round(x.r!.demand)) }]} />
            </div>
          )}

          <div className="op-card bg-white overflow-hidden">
            <div className="p-3 border-b border-[#EAECF0] flex items-center gap-2"><FolderTree className="w-4 h-4 text-[#14706B]" /><h3 className="text-xs font-semibold uppercase tracking-wider">Hierarchy</h3></div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs min-w-[820px]">
                <thead>
                  <tr className="bg-[#F9FAFB] text-[#667085] border-b border-[#EAECF0]">
                    <th className="py-2 px-3 text-start font-semibold">Category</th>
                    <th className="py-2 px-3 text-start font-semibold">Level</th>
                    <th className="py-2 px-3 text-start font-semibold">Buyer</th>
                    <th className="py-2 px-3 text-end font-semibold">SKUs</th>
                    <th className="py-2 px-3 text-end font-semibold">Stock value</th>
                    <th className="py-2 px-3 text-end font-semibold">Daily demand</th>
                    <th className="py-2 px-3 text-end font-semibold">Days of cover</th>
                    <th className="py-2 px-3 text-end font-semibold">Out of stock</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F2F4F7]">
                  {children(null).map((n) => renderNode(n, 0))}
                  {nodes.length === 0 && <tr><td colSpan={8} className="py-6 text-center text-[#667085]">No categories yet.{canEdit ? ' Add departments, categories and MCs below.' : ''}</td></tr>}
                </tbody>
              </table>
            </div>
          </div>

          {unmapped.length > 0 && (
            <div className="op-card bg-white p-4 space-y-2">
              <h3 className="text-xs font-semibold text-[#B54708] uppercase tracking-wider">Material groups not in the hierarchy ({unmapped.length})</h3>
              <p className="text-[11px] text-[#667085]">These SAP material groups have stock but no merchandise category yet, so they are missing from category roll-ups.{canEdit ? ' Add them as merchandise categories below with the same code.' : ''}</p>
              <div className="flex flex-wrap gap-2 text-xs">
                {unmapped.slice(0, 60).map(([g, r]) => <span key={g || 'none'} className="px-2 py-1 rounded border border-[#EAECF0] bg-[#F9FAFB] font-mono">{g || '(no group)'} · {r.skus} SKUs</span>)}
              </div>
            </div>
          )}
        </>
      )}

      <MasterTable title="Edit categories" table="merchandise_categories" module="categories" canEdit={canEdit} onChanged={() => setVersion((v) => v + 1)}
        description="A child's code starts with its parent's code (for example 10 → 1010 → 101010)."
        columns={[
          { key: 'code', label: 'Code', pk: true },
          { key: 'name', label: 'Name', required: true },
          { key: 'level', label: 'Level', required: true, options: ['Department', 'Category', 'Merchandise Category'].map((v) => ({ value: v, label: v })) },
          { key: 'parent_code', label: 'Parent', options: nodes.filter((n) => n.level !== 'Merchandise Category').map((n) => ({ value: n.code, label: `${n.code} · ${n.name}` })) },
          { key: 'buyer_code', label: 'Buyer', options: buyers.map((b) => ({ value: b.code, label: `${b.code} · ${b.name}` })) },
          { key: 'temp_zone', label: 'Temperature zone', options: ['Ambient', 'Chilled', 'Frozen', 'Secure'].map((v) => ({ value: v, label: v })) },
          { key: 'is_perishable', label: 'Perishable', type: 'bool' },
          { key: 'is_active', label: 'Active', type: 'bool' },
        ]} />
    </div>
  );
}
