// /supabase/functions/_shared/auth/claims.ts
// Builds a user's live_retail_claims from user_tenant_memberships,
// tenant_roles and user_store_assignments and writes them to app_metadata,
// where the app and row-level security read them. Used by auth-store-claims
// (sign-in refresh) and admin-users (after an administrator's change).

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export interface RoleFlags {
  can_view_all_stores: boolean;
  can_manage_users: boolean;
  can_view_financial_yield: boolean;
  can_access_audit_log: boolean;
  can_configure_reorder: boolean;
  can_override_sto_decision: boolean;
}

const ADMINS = ["system_admin", "tenant_admin", "admin", "integration_admin"];
const MANAGERS = ["store_manager", "district_manager", "regional_manager"];
const NETWORK = ["regional_manager", "district_manager", "supply_chain", "buyer", "auditor"];

/** Default permissions for a role when its tenant_roles row is first created. */
export function defaultRoleFlags(role: string): RoleFlags {
  const admin = ADMINS.includes(role);
  const manager = MANAGERS.includes(role);
  return {
    can_view_all_stores: admin || NETWORK.includes(role),
    can_manage_users: admin && role !== "integration_admin",
    can_view_financial_yield: admin || manager || role === "buyer" || role === "supply_chain",
    can_access_audit_log: admin || manager || role === "auditor",
    can_configure_reorder: admin || manager || role === "buyer" || role === "supply_chain",
    can_override_sto_decision: admin || manager,
  };
}

/** The tenant_roles id for a role name, creating the row with defaults if needed. */
export async function ensureTenantRole(db: SupabaseClient, tenantId: string, role: string): Promise<string> {
  const { data: existing, error } = await db.from("tenant_roles").select("id")
    .eq("tenant_id", tenantId).eq("role_name", role).maybeSingle();
  if (error) throw new Error(error.message);
  if (existing) return existing.id as string;
  const { data, error: insErr } = await db.from("tenant_roles")
    .insert({ tenant_id: tenantId, role_name: role, ...defaultRoleFlags(role) }).select("id").single();
  if (insErr) throw new Error(insErr.message);
  return data.id as string;
}

export type IssueResult =
  | { ok: true; role: string; stores: number }
  | { ok: false; status: number; error: string };

/**
 * Re-issues the user's claims for a tenant. A user without an active
 * membership loses access to the tenant: their claims are removed.
 */
export async function issueClaims(db: SupabaseClient, userId: string, tenantId: string): Promise<IssueResult> {
  const { data: membership, error: mErr } = await db
    .from("user_tenant_memberships")
    .select("is_active, tenant_roles:primary_role_id (role_name, can_view_all_stores, can_access_audit_log, can_view_financial_yield)")
    .eq("user_id", userId).eq("tenant_id", tenantId).maybeSingle();
  if (mErr) return { ok: false, status: 500, error: mErr.message };

  if (!membership || membership.is_active === false) {
    // Withdraw access only if the user currently holds claims for THIS tenant;
    // a request naming another tenant must not touch their real claims.
    const { data: u } = await db.auth.admin.getUserById(userId);
    const meta = (u?.user?.app_metadata ?? {}) as Record<string, any>;
    const current = meta.live_retail_claims?.tenant_id ?? meta.tenant_id;
    if (current === tenantId) {
      const { error } = await db.auth.admin.updateUserById(userId, {
        app_metadata: { tenant_id: null, role: null, live_retail_claims: null },
      });
      if (error) return { ok: false, status: 500, error: error.message };
    }
    return { ok: false, status: 403, error: "user is not an active member of this tenant" };
  }

  const { data: assignments, error: aErr } = await db
    .from("user_store_assignments")
    .select("store_id, access_level, can_approve_pr, can_execute_emergency_po, can_adjust_safety_stock, expires_at, stores(name)")
    .eq("user_id", userId).eq("tenant_id", tenantId);
  if (aErr) return { ok: false, status: 500, error: aErr.message };

  type RoleRow = { role_name?: string; can_view_all_stores?: boolean; can_access_audit_log?: boolean; can_view_financial_yield?: boolean };
  const raw = membership.tenant_roles as unknown as RoleRow | RoleRow[] | null;
  const roleRow: RoleRow | undefined = Array.isArray(raw) ? raw[0] : raw ?? undefined;
  const now = Date.now();

  const stores = (assignments ?? [])
    .filter((a: any) => !a.expires_at || new Date(a.expires_at).getTime() > now)
    .map((a: any) => ({
      store_id: a.store_id,
      store_name: (Array.isArray(a.stores) ? a.stores[0]?.name : a.stores?.name) ?? undefined,
      level: a.access_level,
      perms: { approve: a.can_approve_pr, emergency: a.can_execute_emergency_po, adjust_safety: a.can_adjust_safety_stock },
    }));

  const role = roleRow?.role_name || "floor_staff";
  const claims = {
    tenant_id: tenantId,
    role,
    stores,
    global_perms: {
      view_all: roleRow?.can_view_all_stores || false,
      audit: roleRow?.can_access_audit_log || false,
      financials: roleRow?.can_view_financial_yield || false,
    },
    issued_at: now,
  };
  const { error } = await db.auth.admin.updateUserById(userId, {
    app_metadata: { tenant_id: tenantId, role, live_retail_claims: claims },
  });
  if (error) return { ok: false, status: 500, error: error.message };
  return { ok: true, role, stores: stores.length };
}
