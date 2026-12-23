'use client';

// Which module of the authorization matrix each screen belongs to. The server
// enforces permissions; this keeps people off screens that are not theirs.

import React from 'react';
import { usePathname } from 'next/navigation';
import { useStoreContext } from '@/hooks/useStoreContext';
import { RoleGuard } from '@/components/domain/RoleGuard';
import type { AccessLevel } from '@/lib/roles';

// First match wins. Screens not listed are open to every signed-in member.
const ROUTES: [prefix: string, module: string, require?: AccessLevel][] = [
  ['/admin/pos-connections/new', 'integration', 'edit'],
  ['/admin/pos-connections', 'integration'],
  ['/admin/pos-control-tower', 'integration'],
  ['/admin/integrations', 'integration'],
  ['/admin/quarantine', 'integration'],
  ['/admin/dead-letter', 'integration'],
  ['/admin/reconciliation', 'inventory', 'approve'],
  ['/admin/policies', 'procurement'],
  ['/admin/decision-governance', 'reports'],
  ['/admin/context-intelligence', 'reports'],
  ['/admin/architecture', 'org'],
  ['/admin/stores', 'org'],
  ['/admin/org-structure', 'org'],
  ['/admin/categories', 'categories'],
  ['/admin/roles', 'users'],
  ['/admin/users', 'users'],
  ['/admin/audit', 'audit'],
  ['/admin/transaction-logs', 'translogs'],
  ['/admin', 'org'],
  ['/manager/alerts', 'procurement'],
  ['/manager/procurement', 'procurement'],
  ['/manager', 'reports'],
  ['/insights', 'reports'],
  ['/reports', 'reports'],
  ['/dashboard', 'procurement'],
  ['/procurement', 'procurement'],
  ['/replenishment', 'procurement'],
  ['/counts', 'counts'],
  ['/backstore', 'backstore'],
];

export function PageGuard({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? '';
  const { loaded, tenantId } = useStoreContext();
  // Until the claims are read the role is only a placeholder.
  if (!loaded) return null;
  if (!tenantId) {
    return (
      <div className="op-card bg-white p-10 text-center text-sm text-[#475467]">
        Your account is not assigned to a tenant or store yet. Ask an administrator to provision it, then sign in again.
      </div>
    );
  }
  const rule = ROUTES.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`));
  if (!rule) return <>{children}</>;
  return <RoleGuard module={rule[1]} require={rule[2]}>{children}</RoleGuard>;
}
