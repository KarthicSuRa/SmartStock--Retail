// /supabase/functions/_shared/purchasing-mode.ts
// The tenant's purchasing level (purchasing_settings, 0910; docs/DECISIONS.md
// decision 0). A tenant without a row is in level 1, RECOMMEND. If the table
// cannot be read the level is reported as an error, never guessed: callers
// that would write to SAP must refuse.

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export type PurchasingMode = "RECOMMEND" | "SAP_REQUISITIONS";
export interface PurchasingSettings { mode: PurchasingMode; changedAt: string | null }

export async function loadPurchasingSettings(db: SupabaseClient, tenantId: string): Promise<PurchasingSettings> {
  const { data, error } = await db
    .from("purchasing_settings").select("mode, changed_at").eq("tenant_id", tenantId).maybeSingle();
  if (error) throw new Error(`Purchasing level could not be read: ${error.message}`);
  if (!data) return { mode: "RECOMMEND", changedAt: null };
  return { mode: data.mode === "SAP_REQUISITIONS" ? "SAP_REQUISITIONS" : "RECOMMEND", changedAt: data.changed_at ?? null };
}

/** Text shown to the approver, by level. */
export function approvalNote(mode: PurchasingMode): string {
  return mode === "SAP_REQUISITIONS"
    ? "Sent to SAP in the next requisition batch"
    : "Raise it in SAP and mark it Raised";
}
