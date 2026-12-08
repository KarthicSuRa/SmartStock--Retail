'use client';

// /src/app/(desktop)/admin/users/page.tsx
// User directory and access, live from the admin-users Edge Function:
// invite people, set their role and store access, deactivate or reactivate
// them. Changes re-issue the user's sign-in claims on the server and are
// written to the audit log.

import React, { useMemo, useState } from 'react';
import { Mail, Search, UserPlus, X } from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { PageHeader, RoleGuard } from '@/components/domain/RoleGuard';
import { ErrorBanner, Loading } from '@/components/ui/Live';
import { useToast } from '@/hooks/useToast';
import { useStoreContext } from '@/hooks/useStoreContext';
import { supabase } from '@/lib/supabase';
import { must, useLive } from '@/lib/live';
import { invokeFunction, formatAgo } from '@/lib/operations';
import { ROLES, roleLabel } from '@/lib/roles';

interface StoreAccess { store_id: string; access_level: 'read' | 'write' | 'manager' | 'admin'; approve?: boolean; emergency?: boolean; adjust_safety?: boolean; count?: boolean }
interface AdminUser {
  user_id: string;
  email: string;
  display_name: string;
  managed: boolean;
  is_active: boolean;
  role: string | null;
  claims_role: string | null;
  confirmed: boolean;
  last_sign_in_at: string | null;
  stores: StoreAccess[];
}

const USER_ADMINS = new Set(['system_admin', 'tenant_admin', 'admin']);
const ASSIGNABLE = ROLES.map((r) => r.key).concat('tenant_admin');
const LEVELS: StoreAccess['access_level'][] = ['read', 'write', 'manager', 'admin'];
const MANAGERISH = new Set(['store_manager', 'regional_manager', 'district_manager', 'system_admin', 'tenant_admin']);

/** Sensible store access for a role; the admin can change it. */
function defaultAccess(role: string, storeId: string): StoreAccess {
  const manager = MANAGERISH.has(role);
  const reads = role === 'auditor';
  return { store_id: storeId, access_level: manager ? 'manager' : reads ? 'read' : 'write', approve: manager, emergency: manager, adjust_safety: manager || role === 'supply_chain', count: !reads };
}

export default function UsersPage() {
  return (
    <RoleGuard module="users">
      <UsersInner />
    </RoleGuard>
  );
}

function UsersInner() {
  const { tenantId, verifiedRole, userId } = useStoreContext();
  const { toast } = useToast();
  const canManage = Boolean(verifiedRole && USER_ADMINS.has(verifiedRole));
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<AdminUser | null>(null);
  const [inviting, setInviting] = useState(false);

  const stores = useLive(async () => must(await supabase.from('stores').select('id, name, sap_plant_code').order('name')) as { id: string; name: string; sap_plant_code: string | null }[], [], [], Boolean(tenantId));
  const users = useLive(async () => {
    const { data, error } = await invokeFunction<{ users: AdminUser[] }>('admin-users', { action: 'list' });
    if (error) throw new Error(error);
    return data?.users ?? [];
  }, [], [] as AdminUser[], Boolean(tenantId && canManage));

  const storeName = (id: string) => stores.data.find((s) => s.id === id)?.name ?? id.slice(0, 8);
  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return users.data.filter((u) => !q || [u.display_name, u.email, u.role ?? ''].some((v) => v.toLowerCase().includes(q)));
  }, [users.data, query]);

  const save = async (body: Record<string, unknown>, done: string) => {
    const { error } = await invokeFunction('admin-users', body);
    if (error) { toast({ type: 'error', title: 'Not saved', description: error }); return false; }
    toast({ type: 'success', title: done, description: 'Takes effect at the user’s next sign-in or token refresh (within an hour).' });
    users.refresh();
    return true;
  };

  if (!canManage) {
    return (
      <div className="space-y-5">
        <PageHeader title="Users & Access" subtitle="Invite people, set their role and the stores they work in." />
        <div className="op-card bg-white p-6 text-xs text-[#475467]">Only a system or tenant administrator can manage users. Your role: <b>{roleLabel(verifiedRole ?? 'unknown')}</b>.</div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <PageHeader
        title="Users & Access"
        subtitle="Invite people, set their role and the stores they work in. Changes are applied on the server and written to the audit log."
        badge={<Badge status="healthy" size="sm">{users.data.filter((u) => u.is_active).length} active users</Badge>}
        actions={<button onClick={() => setInviting(true)} className="inline-flex items-center gap-1.5 px-3 h-9 rounded-lg bg-[#14706B] text-white text-xs font-semibold"><UserPlus className="w-4 h-4" /> Invite user</button>}
      />
      <ErrorBanner error={users.error ?? stores.error} onRetry={users.refresh} />

      <div className="op-card bg-white overflow-hidden">
        <div className="p-3 border-b border-[#EAECF0] flex items-center justify-between gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute start-2.5 top-2.5 text-[#98A2B3]" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search name, email, role…" className="ps-8 pe-3 py-2 border border-[#D0D5DD] rounded-lg text-xs w-64" />
          </div>
          <span className="text-[11px] text-[#667085]">{rows.length} of {users.data.length}</span>
        </div>
        {users.loading && users.data.length === 0 ? <Loading /> : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs min-w-[820px]">
              <thead>
                <tr className="border-b border-[#EAECF0] bg-[#F9FAFB] text-[#667085]">
                  <th className="py-2.5 px-3 text-start font-semibold">User</th>
                  <th className="py-2.5 px-3 text-start font-semibold">Role</th>
                  <th className="py-2.5 px-3 text-start font-semibold">Stores</th>
                  <th className="py-2.5 px-3 text-start font-semibold">Last sign-in</th>
                  <th className="py-2.5 px-3 text-start font-semibold">Status</th>
                  <th className="py-2.5 px-3" />
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EAECF0]">
                {rows.map((u) => (
                  <tr key={u.user_id} className={u.is_active ? '' : 'opacity-60'}>
                    <td className="py-2.5 px-3"><div className="font-semibold text-[#101828]">{u.display_name}{u.user_id === userId ? ' (you)' : ''}</div><div className="text-[11px] text-[#667085]">{u.email}</div></td>
                    <td className="py-2.5 px-3 font-semibold text-[#344054]">
                      {u.role ? roleLabel(u.role) : '—'}
                      {u.claims_role && u.role && u.claims_role !== u.role && <div className="text-[10px] font-normal text-[#B54708]">Signed in as {roleLabel(u.claims_role)} until refresh</div>}
                    </td>
                    <td className="py-2.5 px-3 text-[#475467]">{u.stores.length === 0 ? <span className="text-[#667085]">None assigned</span> : u.stores.map((s) => `${storeName(s.store_id)} (${s.access_level})`).join(', ')}</td>
                    <td className="py-2.5 px-3 font-mono text-[#667085]">{u.last_sign_in_at ? formatAgo(u.last_sign_in_at) : u.confirmed ? 'never' : 'invite pending'}</td>
                    <td className="py-2.5 px-3">
                      {!u.managed ? <Badge status="warning" size="sm">Not managed</Badge> : u.is_active ? <Badge status="healthy" size="sm">Active</Badge> : <Badge status="critical" size="sm">Deactivated</Badge>}
                    </td>
                    <td className="py-2.5 px-3 text-end"><button onClick={() => setEditing(u)} className="text-[#14706B] font-semibold hover:underline">Edit</button></td>
                  </tr>
                ))}
                {rows.length === 0 && <tr><td colSpan={6} className="py-8 text-center text-[#667085]">No users found.</td></tr>}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <p className="text-[11px] text-[#667085]">&ldquo;Not managed&rdquo; users have access from an older setup without a membership record; saving them once makes them managed here.</p>

      {editing && (
        <AccessDialog
          title={`Access for ${editing.display_name}`}
          initialRole={editing.role ?? 'floor_staff'}
          initialStores={editing.stores}
          initialActive={editing.is_active}
          stores={stores.data}
          self={editing.user_id === userId}
          onCancel={() => setEditing(null)}
          onSave={async (role, access, active) => {
            if (await save({ action: 'update', user_id: editing.user_id, role, stores: access, is_active: active }, `${editing.display_name} updated`)) setEditing(null);
          }}
        />
      )}
      {inviting && (
        <AccessDialog
          title="Invite a user"
          invite
          initialRole="floor_staff"
          initialStores={[]}
          initialActive
          stores={stores.data}
          onCancel={() => setInviting(false)}
          onSave={async (role, access, _active, email, name) => {
            if (await save({ action: 'invite', email, full_name: name, role, stores: access, redirect_to: `${window.location.origin}/login` }, `Invitation sent to ${email}`)) setInviting(false);
          }}
        />
      )}
    </div>
  );
}

function AccessDialog({ title, invite, initialRole, initialStores, initialActive, stores, self, onCancel, onSave }: {
  title: string;
  invite?: boolean;
  initialRole: string;
  initialStores: StoreAccess[];
  initialActive: boolean;
  stores: { id: string; name: string; sap_plant_code: string | null }[];
  self?: boolean;
  onCancel: () => void;
  onSave: (role: string, stores: StoreAccess[], active: boolean, email?: string, name?: string) => Promise<void>;
}) {
  const [role, setRole] = useState(initialRole);
  const [access, setAccess] = useState<StoreAccess[]>(initialStores);
  const [active, setActive] = useState(initialActive);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  const toggleStore = (id: string) => setAccess((prev) => prev.some((a) => a.store_id === id) ? prev.filter((a) => a.store_id !== id) : [...prev, defaultAccess(role, id)]);
  const patch = (id: string, p: Partial<StoreAccess>) => setAccess((prev) => prev.map((a) => (a.store_id === id ? { ...a, ...p } : a)));
  const valid = !invite || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="bg-white rounded-xl w-full max-w-2xl max-h-[90vh] overflow-y-auto p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold text-[#101828] flex items-center gap-2">{invite && <Mail className="w-4 h-4 text-[#14706B]" />}{title}</h2>
          <button onClick={onCancel} aria-label="Close"><X className="w-4 h-4 text-[#667085]" /></button>
        </div>
        {invite && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="text-xs font-semibold text-[#344054]">Email<input value={email} onChange={(e) => setEmail(e.target.value)} type="email" className="mt-1 w-full px-3 py-2 border border-[#D0D5DD] rounded-lg text-xs" /></label>
            <label className="text-xs font-semibold text-[#344054]">Full name (optional)<input value={name} onChange={(e) => setName(e.target.value)} className="mt-1 w-full px-3 py-2 border border-[#D0D5DD] rounded-lg text-xs" /></label>
          </div>
        )}
        <label className="block text-xs font-semibold text-[#344054]">Role
          <select value={role} onChange={(e) => setRole(e.target.value)} disabled={self} className="mt-1 w-full px-2 py-2 border border-[#D0D5DD] rounded-lg text-xs bg-white disabled:bg-[#F9FAFB]">
            {ASSIGNABLE.map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}
          </select>
          {self && <span className="block mt-1 font-normal text-[11px] text-[#667085]">You cannot change your own role.</span>}
        </label>
        <div>
          <p className="text-xs font-semibold text-[#344054] mb-1">Stores</p>
          <div className="border border-[#EAECF0] rounded-lg divide-y divide-[#EAECF0]">
            {stores.map((s) => {
              const a = access.find((x) => x.store_id === s.id);
              return (
                <div key={s.id} className="p-2 text-xs space-y-1.5">
                  <label className="flex items-center gap-2 font-semibold text-[#101828]">
                    <input type="checkbox" checked={Boolean(a)} onChange={() => toggleStore(s.id)} /> {s.sap_plant_code ? `${s.sap_plant_code} · ` : ''}{s.name}
                  </label>
                  {a && (
                    <div className="flex flex-wrap items-center gap-3 ps-6 text-[#475467]">
                      <select value={a.access_level} onChange={(e) => patch(s.id, { access_level: e.target.value as StoreAccess['access_level'] })} className="border border-[#D0D5DD] rounded px-1.5 py-1 bg-white">
                        {LEVELS.map((l) => <option key={l} value={l}>{l}</option>)}
                      </select>
                      <label className="flex items-center gap-1"><input type="checkbox" checked={Boolean(a.approve)} onChange={(e) => patch(s.id, { approve: e.target.checked })} /> Approve requisitions</label>
                      <label className="flex items-center gap-1"><input type="checkbox" checked={Boolean(a.emergency)} onChange={(e) => patch(s.id, { emergency: e.target.checked })} /> Urgent requisitions</label>
                      <label className="flex items-center gap-1"><input type="checkbox" checked={Boolean(a.adjust_safety)} onChange={(e) => patch(s.id, { adjust_safety: e.target.checked })} /> Safety stock</label>
                      <label className="flex items-center gap-1"><input type="checkbox" checked={a.count !== false} onChange={(e) => patch(s.id, { count: e.target.checked })} /> Counts</label>
                    </div>
                  )}
                </div>
              );
            })}
            {stores.length === 0 && <p className="p-3 text-xs text-[#667085]">No stores yet. Run the SAP master-data sync first.</p>}
          </div>
        </div>
        {!invite && (
          <label className="flex items-center gap-2 text-xs font-semibold text-[#344054]">
            <input type="checkbox" checked={active} disabled={self} onChange={(e) => setActive(e.target.checked)} /> Active (unticking signs the user out of SmartStock)
          </label>
        )}
        <div className="flex justify-end gap-2">
          <button onClick={onCancel} className="px-3 h-9 rounded-lg border border-[#D0D5DD] text-xs font-semibold">Cancel</button>
          <button disabled={!valid || busy} onClick={async () => { setBusy(true); await onSave(role, access, active, email.trim(), name.trim()); setBusy(false); }}
            className="px-3 h-9 rounded-lg bg-[#14706B] text-white text-xs font-semibold disabled:opacity-40">{busy ? 'Saving…' : invite ? 'Send invitation' : 'Save'}</button>
        </div>
      </div>
    </div>
  );
}
