// /supabase/functions/_shared/automation.ts
// Administrator pauses for automatic behaviour (automation_controls, 0860).
// A missing row means "running". If the table cannot be read the control is
// treated as paused: when in doubt, automation stops rather than acts.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export type ControlKey = "auto_reorder" | "auto_release_critical" | "sap_batch_execute";
export interface ControlState { paused: boolean; reason: string | null }

export async function loadControls(db: SupabaseClient, tenantId: string): Promise<Record<ControlKey, ControlState>> {
  const keys: ControlKey[] = ["auto_reorder", "auto_release_critical", "sap_batch_execute"];
  const { data, error } = await db.from("automation_controls").select("control_key, is_paused, reason").eq("tenant_id", tenantId);
  if (error) {
    console.error("[automation] controls unreadable, pausing automation:", error.message);
    return Object.fromEntries(keys.map((k) => [k, { paused: true, reason: "Automation controls could not be read" }])) as Record<ControlKey, ControlState>;
  }
  const out = Object.fromEntries(keys.map((k) => [k, { paused: false, reason: null }])) as Record<ControlKey, ControlState>;
  for (const r of data ?? []) {
    if (keys.includes(r.control_key as ControlKey)) out[r.control_key as ControlKey] = { paused: Boolean(r.is_paused), reason: r.reason ?? null };
  }
  return out;
}
