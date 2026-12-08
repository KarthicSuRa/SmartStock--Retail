'use client';

// /src/lib/roles.ts
// SmartStock — Role catalog, module authorization matrix & restriction checks.
// The matrix is stored per tenant in app_roles / role_module_permissions
// (administrators write, everyone reads; 0850). A module a tenant has not
// configured falls back to DEFAULT_MATRIX. The matrix decides which screens a
// role sees; what a user may change is enforced again on the server (RLS and
// the Edge Functions), whatever the matrix says.

import { useEffect, useState } from 'react';
import { supabase } from '@/lib/supabase';
import { useStoreContext } from '@/hooks/useStoreContext';

export type AccessLevel = 'none' | 'view' | 'edit' | 'approve';
export const ACCESS_ORDER: AccessLevel[] = ['none', 'view', 'edit', 'approve'];

export interface RoleDef {
  key: string;
  label: string;
  description: string;
  scope: 'Store' | 'Region' | 'Network' | 'Tenant';
}

export const ROLES: RoleDef[] = [
  { key: 'store_manager', label: 'Store Manager', description: 'Runs one store: approves counts, adjustments, STOs and assigns staff tasks.', scope: 'Store' },
  { key: 'floor_staff', label: 'Floor Staff', description: 'Scans, counts, moves bins, logs damage and completes daily tasks.', scope: 'Store' },
  { key: 'warehouse_staff', label: 'Back-Store / Warehouse Staff', description: 'Receives goods, maintains back-store bins and replenishes the shelf.', scope: 'Store' },
  { key: 'buyer', label: 'Buyer', description: 'Owns merchandise categories; raises and reviews purchase requisitions.', scope: 'Network' },
  { key: 'regional_manager', label: 'Regional Manager', description: 'Oversees several stores; regional approvals and reporting.', scope: 'Region' },
  { key: 'supply_chain', label: 'Supply Chain', description: 'Replenishment, procurement and FEFO across the network.', scope: 'Network' },
  { key: 'auditor', label: 'Auditor (Read-only)', description: 'Read-only access to ledgers, reports and audit logs.', scope: 'Tenant' },
  { key: 'integration_admin', label: 'Integration Admin', description: 'POS / SAP connectors, quarantine, dead-letter and transaction logs.', scope: 'Tenant' },
  { key: 'system_admin', label: 'System Admin', description: 'Users, roles, org structure, master data and all configuration.', scope: 'Tenant' },
];

export interface ModuleDef {
  key: string;
  label: string;
  group: 'Operations' | 'Master Data' | 'Governance' | 'Integration';
}

export const MODULES: ModuleDef[] = [
  { key: 'inventory', label: 'Inventory & Ledger', group: 'Operations' },
  { key: 'backstore', label: 'Back-Store Stock Mapping', group: 'Operations' },
  { key: 'counts', label: 'Cycle Counts', group: 'Operations' },
  { key: 'tasks', label: 'Daily Tasks & Communication', group: 'Operations' },
  { key: 'procurement', label: 'Procurement & Replenishment', group: 'Operations' },
  { key: 'reports', label: 'Reports & Exports', group: 'Operations' },
  { key: 'categories', label: 'Category / MC Grouping', group: 'Master Data' },
  { key: 'org', label: 'Org Structure', group: 'Master Data' },
  { key: 'users', label: 'Users & Roles', group: 'Governance' },
  { key: 'audit', label: 'Audit Logs', group: 'Governance' },
  { key: 'translogs', label: 'Success / Error Logs', group: 'Integration' },
  { key: 'integration', label: 'POS / SAP Integration', group: 'Integration' },
];

type Matrix = Record<string, Record<string, AccessLevel>>;

const row = (levels: AccessLevel[]): Record<string, AccessLevel> =>
  Object.fromEntries(MODULES.map((m, i) => [m.key, levels[i]]));

// Column order = MODULES order:
//                      inv     back    counts  tasks    proc     reports cat     org     users    audit   translog integ
export const DEFAULT_MATRIX: Matrix = {
  store_manager:     row(['approve', 'approve', 'approve', 'approve', 'edit', 'view', 'view', 'view', 'view', 'view', 'view', 'none']),
  floor_staff:       row(['view', 'edit', 'edit', 'edit', 'none', 'none', 'none', 'none', 'none', 'none', 'none', 'none']),
  warehouse_staff:   row(['view', 'edit', 'edit', 'edit', 'view', 'none', 'none', 'none', 'none', 'none', 'none', 'none']),
  buyer:             row(['view', 'view', 'none', 'view', 'approve', 'view', 'edit', 'view', 'none', 'none', 'none', 'none']),
  regional_manager:  row(['approve', 'view', 'approve', 'view', 'approve', 'edit', 'view', 'view', 'view', 'view', 'view', 'none']),
  supply_chain:      row(['edit', 'view', 'view', 'view', 'approve', 'edit', 'edit', 'view', 'none', 'view', 'view', 'view']),
  auditor:           row(['view', 'view', 'view', 'view', 'view', 'view', 'view', 'view', 'view', 'view', 'view', 'view']),
  integration_admin: row(['view', 'none', 'none', 'none', 'none', 'view', 'view', 'view', 'none', 'view', 'approve', 'approve']),
  system_admin:      row(['approve', 'approve', 'approve', 'approve', 'approve', 'approve', 'approve', 'approve', 'approve', 'approve', 'approve', 'approve']),
};

export type { Matrix };

/** Server role names that share another role's matrix row. */
const ROLE_ALIAS: Record<string, string> = {
  floor_worker: 'floor_staff',
  tenant_admin: 'system_admin',
  admin: 'system_admin',
  district_manager: 'regional_manager',
};
export const matrixRole = (role: string): string => ROLE_ALIAS[role] ?? role;

// One copy of the tenant's matrix for the whole app.
let cached: { tenant: string; matrix: Matrix } | null = null;
let inflight: Promise<Matrix> | null = null;
const listeners = new Set<(m: Matrix) => void>();

function merge(rows: { role_key: string; module_key: string; access_level: AccessLevel }[]): Matrix {
  const m: Matrix = JSON.parse(JSON.stringify(DEFAULT_MATRIX));
  for (const r of rows) m[r.role_key] = { ...(m[r.role_key] ?? {}), [r.module_key]: r.access_level };
  return m;
}

export async function loadMatrix(tenantId: string, force = false): Promise<Matrix> {
  if (!force && cached?.tenant === tenantId) return cached.matrix;
  if (!force && inflight) return inflight;
  inflight = (async () => {
    const { data, error } = await supabase.from('role_module_permissions').select('role_key, module_key, access_level');
    if (error) throw new Error(error.message);
    const matrix = merge((data ?? []) as any);
    cached = { tenant: tenantId, matrix };
    listeners.forEach((l) => l(matrix));
    return matrix;
  })().finally(() => { inflight = null; });
  return inflight;
}

/** The tenant's matrix (DEFAULT_MATRIX until it has loaded). */
export function useMatrix(): { matrix: Matrix; loaded: boolean; error: string | null } {
  const { tenantId } = useStoreContext();
  const [matrix, setMatrix] = useState<Matrix>(cached?.matrix ?? DEFAULT_MATRIX);
  const [loaded, setLoaded] = useState(Boolean(cached && cached.tenant === tenantId));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const l = (m: Matrix) => { setMatrix(m); setLoaded(true); };
    listeners.add(l);
    if (tenantId) loadMatrix(tenantId).then(l).catch((e) => { setError(e.message); setLoaded(true); });
    return () => { listeners.delete(l); };
  }, [tenantId]);
  return { matrix, loaded, error };
}

/** Saves one role × module level for the tenant (administrators only, by RLS). */
export async function saveLevel(tenantId: string, role: string, module: string, level: AccessLevel): Promise<void> {
  const def = ROLES.find((r) => r.key === role);
  const { error: e1 } = await supabase.from('app_roles').upsert(
    { tenant_id: tenantId, role_key: role, label: def?.label ?? role, description: def?.description ?? null, scope: def?.scope ?? 'Store', is_system: true },
    { onConflict: 'tenant_id,role_key' });
  if (e1) throw new Error(e1.message);
  const { error: e2 } = await supabase.from('role_module_permissions').upsert(
    { tenant_id: tenantId, role_key: role, module_key: module, access_level: level, updated_at: new Date().toISOString() },
    { onConflict: 'tenant_id,role_key,module_key' });
  if (e2) throw new Error(e2.message);
  await loadMatrix(tenantId, true);
}

/** Removes the tenant's overrides so every role uses DEFAULT_MATRIX again. */
export async function resetMatrix(tenantId: string): Promise<void> {
  const { error } = await supabase.from('role_module_permissions').delete().eq('tenant_id', tenantId);
  if (error) throw new Error(error.message);
  await loadMatrix(tenantId, true);
}

export function roleLabel(key: string): string {
  return ROLES.find((r) => r.key === key)?.label ?? key.replace(/_/g, ' ');
}

export function levelFor(matrix: Matrix, role: string, module: string): AccessLevel {
  return matrix[matrixRole(role)]?.[module] ?? 'none';
}

export function meets(level: AccessLevel, required: AccessLevel): boolean {
  return ACCESS_ORDER.indexOf(level) >= ACCESS_ORDER.indexOf(required);
}

/** Hook: current role's access to a module, plus convenience flags. */
export function useAuthorization(module: string) {
  const { role } = useStoreContext();
  const { matrix, loaded } = useMatrix();
  const level = levelFor(matrix, role, module);
  return {
    role,
    loaded,
    level,
    canView: meets(level, 'view'),
    canEdit: meets(level, 'edit'),
    canApprove: meets(level, 'approve'),
  };
}
