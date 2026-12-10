'use client';

// /src/lib/activity-log.ts
// SmartStock — Unified audit trail + transaction success/error log.
// User actions are written to audit_log by the server (log_user_action, 0860),
// which records the signed-in user and their verified role itself; system
// transactions are written to transaction_log by the Edge Functions. Both are
// read back by ActivityLogView.

import { supabase } from '@/lib/supabase';

export type LogStatus = 'success' | 'error' | 'warning';
export type LogSource = 'user' | 'system';

export interface ActivityEntry {
  id: string;
  ts: string; // ISO UTC
  actor: string;
  role: string;
  source: LogSource;
  module: string; // matches MODULES keys in roles.ts (+ 'pos', 'sap', 'auth')
  action: string;
  entity: string;
  status: LogStatus;
  message?: string;
  ref?: string; // transaction / document reference
  durationMs?: number;
}

export const LOG_MODULES: { key: string; label: string }[] = [
  { key: 'inventory', label: 'Inventory & Ledger' },
  { key: 'backstore', label: 'Back-Store Mapping' },
  { key: 'counts', label: 'Cycle Counts' },
  { key: 'tasks', label: 'Daily Tasks' },
  { key: 'procurement', label: 'Procurement' },
  { key: 'pos', label: 'POS Ingestion' },
  { key: 'sap', label: 'SAP S/4HANA Sync' },
  { key: 'categories', label: 'Category / MC' },
  { key: 'org', label: 'Org Structure' },
  { key: 'users', label: 'Users & Roles' },
  { key: 'reports', label: 'Reports' },
  { key: 'auth', label: 'Login / Session' },
];

export function moduleLabel(key: string): string {
  return LOG_MODULES.find((m) => m.key === key)?.label ?? key;
}

/** Kept for callers; the server takes the actor from the session. */
export function setActivityActor(_name: string, _role: string) { /* identity comes from the JWT */ }

/**
 * Records a user action in the tenant's audit trail. Fire-and-forget: a
 * logging failure never blocks the action itself, but it is reported in the
 * console.
 */
export function logActivity(
  entry: Pick<ActivityEntry, 'module' | 'action' | 'entity' | 'status'> & Partial<Pick<ActivityEntry, 'message' | 'ref' | 'role'>>,
): void {
  void supabase
    .rpc('log_user_action', {
      p_module: entry.module,
      p_action: entry.action,
      p_entity: entry.entity,
      p_outcome: entry.status,
      p_message: entry.message ?? null,
      p_ref: entry.ref ?? null,
    })
    .then(({ error }) => { if (error) console.warn('[audit] not recorded:', error.message); });
}
