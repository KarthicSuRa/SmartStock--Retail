'use client';

// /src/app/(desktop)/admin/roles/page.tsx
// SmartStock — Roles, authorization matrix (role × module × access level) and user role assignment.

import { translateString } from '@/i18n/runtime';
import React from 'react';
import { RotateCcw, ShieldCheck } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { ExportMenu } from '@/components/ui/ExportMenu';
import { PageHeader, ReadOnlyBanner, RoleGuard } from '@/components/domain/RoleGuard';
import { useToast } from '@/hooks/useToast';
import Link from 'next/link';
import { AccessLevel, ACCESS_ORDER, levelFor, matrixRole, MODULES, resetMatrix, ROLES, roleLabel, saveLevel, useAuthorization, useMatrix } from '@/lib/roles';
import { logActivity } from '@/lib/activity-log';
import { useLive } from '@/lib/live';
import { fetchDirectory, type Person } from '@/lib/tasks';
import { useStoreContext } from '@/hooks/useStoreContext';
import { ErrorBanner } from '@/components/ui/Live';
import { useI18n } from '@/lib/i18n';

const LEVEL_STYLE: Record<AccessLevel, string> = {
  none: 'bg-[#F2F4F7] text-[#667085]',
  view: 'bg-[#EFF8FF] text-[#175CD3]',
  edit: 'bg-[#FEF6EE] text-[#B54708]',
  approve: 'bg-[#EDFDF5] text-[#027A48]',
};
const LEVEL_SYMBOL: Record<AccessLevel, string> = { none: '—', view: 'V', edit: 'E', approve: 'A' };

export default function RolesPage() {
  return (
    <RoleGuard module="users">
      <RolesInner />
    </RoleGuard>
  );
}

function RolesInner() {
  const { matrix, error: matrixError } = useMatrix();
  const { tenantId } = useStoreContext();
  const { canEdit } = useAuthorization('users');
  const { toast } = useToast();
  const { t } = useI18n();
  const [saving, setSaving] = React.useState<string | null>(null);
  const people = useLive(() => fetchDirectory(), [], [] as Person[], Boolean(tenantId));

  const cycle = async (role: string, module: string) => {
    if (!canEdit || !tenantId || saving) return;
    if (role === 'system_admin' && module === 'users') {
      toast({ type: 'warning', title: 'Protected permission', description: 'System Admin must keep access to Users & Roles (prevents lock-out).' });
      return;
    }
    const cur = levelFor(matrix, role, module);
    const next = ACCESS_ORDER[(ACCESS_ORDER.indexOf(cur) + 1) % ACCESS_ORDER.length];
    setSaving(`${role}|${module}`);
    try {
      await saveLevel(tenantId, role, module, next);
      logActivity({ module: 'users', action: 'Permission changed', entity: `${roleLabel(role)} · ${MODULES.find((x) => x.key === module)?.label}: ${cur} → ${next}`, status: 'success' });
    } catch (e) {
      toast({ type: 'error', title: 'Not saved', description: (e as Error).message });
    } finally {
      setSaving(null);
    }
  };

  const reset = async () => {
    if (!tenantId || !window.confirm(translateString('Reset every role to the standard permissions?'))) return;
    try {
      await resetMatrix(tenantId);
      logActivity({ module: 'users', action: 'Authorization matrix reset to defaults', entity: 'All roles', status: 'success' });
      toast({ type: 'info', title: 'Matrix reset to defaults' });
    } catch (e) {
      toast({ type: 'error', title: 'Not reset', description: (e as Error).message });
    }
  };

  const usersIn = (role: string) => people.data.filter((p) => p.role && matrixRole(p.role) === role).length;

  return (
    <div className="space-y-5">
      <PageHeader
        title={t('Roles & Access')}
        subtitle="Define which modules each role sees. Saved for your organisation; what a user may change is also enforced on the server. Every change is written to the audit log."
        badge={<Badge status="healthy" size="sm">RBAC · Separation of Duties</Badge>}
        actions={
          <ExportMenu
            title="Authorization Matrix"
            module="users"
            landscape
            rows={ROLES}
            columns={[{ header: 'Role', value: (r) => r.label }, { header: 'Scope', value: (r) => r.scope }, ...MODULES.map((m) => ({ header: m.label, value: (r: (typeof ROLES)[number]) => levelFor(matrix, r.key, m.key) }))]}
          />
        }
      />
      <ReadOnlyBanner module="users" />
      <ErrorBanner error={matrixError} />

      {/* Role catalog */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {ROLES.map((r) => (
          <div key={r.key} className="op-card bg-white p-4 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-sm font-bold text-[#101828] flex items-center gap-1.5"><ShieldCheck className="w-4 h-4 text-[#14706B]" /> {r.label}</span>
              <Badge status="neutral" size="sm">{r.scope}</Badge>
            </div>
            <p className="text-xs text-[#475467]">{r.description}</p>
            <div className="text-2xs font-mono text-[#667085]">
              {usersIn(r.key)} users · {MODULES.filter((m) => levelFor(matrix, r.key, m.key) !== 'none').length}/{MODULES.length} modules
            </div>
          </div>
        ))}
      </div>

      {/* Matrix */}
      <div className="op-card bg-white overflow-hidden">
        <div className="p-4 border-b border-[#EAECF0] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h2 className="text-xs font-semibold text-[#101828] ">Authorization matrix</h2>
            <p className="text-2xs text-[#667085]">
              {canEdit ? 'Click a cell to cycle: — none → V view → E edit → A approve.' : 'Read-only.'}
            </p>
          </div>
          <div className="flex items-center gap-2 text-2xs">
            {ACCESS_ORDER.map((l) => (
              <span key={l} className={`px-1.5 py-0.5 rounded font-bold ${LEVEL_STYLE[l]}`}>{LEVEL_SYMBOL[l]} {l}</span>
            ))}
            {canEdit && (
              <button onClick={reset} className="ms-2 inline-flex items-center gap-1 px-2 py-1 rounded border border-[#D0D5DD] text-xs font-semibold text-[#344054]">
                <RotateCcw className="w-3 h-3" /> Reset
              </button>
            )}
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="text-xs border-collapse min-w-[960px] w-full">
            <thead>
              <tr className="bg-[#F9FAFB] text-[#667085] border-b border-[#EAECF0]">
                <th className="py-2 px-3 text-start font-semibold sticky start-0 bg-[#F9FAFB]">Role</th>
                {MODULES.map((m) => (
                  <th key={m.key} className="py-2 px-1 font-semibold text-center align-bottom" title={m.group}>
                    <span className="block max-w-[78px] mx-auto leading-tight">{m.label}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EAECF0]">
              {ROLES.map((r) => (
                <tr key={r.key}>
                  <td className="py-2 px-3 font-semibold text-[#101828] whitespace-nowrap sticky start-0 bg-white">{r.label}</td>
                  {MODULES.map((m) => {
                    const l = levelFor(matrix, r.key, m.key);
                    return (
                      <td key={m.key} className="py-1.5 px-1 text-center">
                        <button
                          onClick={() => cycle(r.key, m.key)}
                          disabled={!canEdit || saving === `${r.key}|${m.key}`}
                          className={`w-8 h-7 rounded font-bold font-mono ${LEVEL_STYLE[l]} ${canEdit ? 'hover:ring-2 hover:ring-[#14706B]/30' : 'cursor-default'}`}
                          aria-label={`${r.label} – ${m.label}: ${l}`}
                          title={`${r.label} – ${m.label}: ${l}`}
                        >
                          {LEVEL_SYMBOL[l]}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="op-card bg-white p-4 flex items-center justify-between gap-3 text-xs">
        <span className="text-[#475467]">Roles and store access of individual users are managed on the Users page.</span>
        <Link href="/admin/users" className="font-semibold text-[#14706B] hover:underline">Manage users →</Link>
      </div>
    </div>
  );
}
