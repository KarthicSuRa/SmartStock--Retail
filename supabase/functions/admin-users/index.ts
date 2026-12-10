// /supabase/functions/admin-users/index.ts
// User administration for one tenant: list members, invite a user, change a
// member's role and store access, deactivate or reactivate them. Changes are
// written to user_tenant_memberships / user_store_assignments (which clients
// cannot write, 0860) and the member's sign-in claims are re-issued at once,
// so the change applies at their next token refresh. Every change is recorded
// in audit_log.
//
// Callers: system_admin, tenant_admin or admin of the tenant.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { authFailureResponse, requireAuth, resolveTenantScope } from "../_shared/security/require-auth.ts";
import { ensureTenantRole, issueClaims } from "../_shared/auth/claims.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-tenant-id",
};

const USER_ADMINS = new Set(["system_admin", "tenant_admin", "admin"]);
const ROLES = new Set([
  "store_manager", "floor_staff", "warehouse_staff", "buyer", "regional_manager", "district_manager",
  "supply_chain", "auditor", "integration_admin", "system_admin", "tenant_admin",
]);
const LEVELS = new Set(["read", "write", "manager", "admin"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

interface StoreAccess { store_id: string; access_level: string; approve?: boolean; emergency?: boolean; adjust_safety?: boolean; count?: boolean }

async function audit(db: SupabaseClient, tenantId: string, actorId: string | undefined, actorRole: string | undefined, action: string, label: string, before: unknown, after: unknown) {
  const { data: actor } = actorId ? await db.auth.admin.getUserById(actorId) : { data: null };
  await db.from("audit_log").insert({
    tenant_id: tenantId,
    actor_user_id: actorId ?? null,
    actor_name: (actor?.user?.user_metadata?.full_name as string | undefined) ?? actor?.user?.email ?? "service",
    actor_role: actorRole ?? "service",
    module_key: "users",
    action,
    entity_type: "user",
    entity_label: label,
    outcome: "success",
    before_state: before ?? null,
    after_state: after ?? null,
  });
}

/** All auth users that belong to the tenant (membership or claims). */
async function tenantAuthUsers(db: SupabaseClient, tenantId: string, memberIds: Set<string>) {
  const users: any[] = [];
  for (let page = 1; page <= 50; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(error.message);
    for (const u of data.users) {
      const meta = (u.app_metadata ?? {}) as Record<string, any>;
      const t = meta.live_retail_claims?.tenant_id ?? meta.tenant_id;
      if (memberIds.has(u.id) || t === tenantId) users.push(u);
    }
    if (data.users.length < 1000) break;
  }
  return users;
}

async function validateStores(db: SupabaseClient, tenantId: string, stores: StoreAccess[]): Promise<string | null> {
  if (!Array.isArray(stores)) return "stores must be a list";
  for (const s of stores) {
    if (!UUID_RE.test(s.store_id ?? "")) return "every store needs a store_id";
    if (!LEVELS.has(s.access_level)) return `access_level must be one of ${[...LEVELS].join(", ")}`;
  }
  if (stores.length === 0) return null;
  const ids = [...new Set(stores.map((s) => s.store_id))];
  const { data, error } = await db.from("stores").select("id").eq("tenant_id", tenantId).in("id", ids);
  if (error) return error.message;
  if ((data ?? []).length !== ids.length) return "a store does not belong to this tenant";
  return null;
}

async function replaceStores(db: SupabaseClient, tenantId: string, userId: string, actorId: string | undefined, stores: StoreAccess[]) {
  const { error: delErr } = await db.from("user_store_assignments").delete().eq("tenant_id", tenantId).eq("user_id", userId);
  if (delErr) throw new Error(delErr.message);
  if (stores.length === 0) return;
  const { error } = await db.from("user_store_assignments").insert(stores.map((s) => ({
    tenant_id: tenantId,
    user_id: userId,
    store_id: s.store_id,
    access_level: s.access_level,
    can_approve_pr: Boolean(s.approve),
    can_execute_emergency_po: Boolean(s.emergency),
    can_adjust_safety_stock: Boolean(s.adjust_safety),
    can_perform_physical_count: s.count !== false,
    assigned_by: actorId ?? null,
  })));
  if (error) throw new Error(error.message);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  const auth = await requireAuth(req, { allowService: true });
  if (!auth.ok) return authFailureResponse(auth, corsHeaders);
  const scope = resolveTenantScope(auth.ctx, req.headers.get("x-tenant-id"));
  if (!scope.ok) return authFailureResponse(scope, corsHeaders);
  const tenantId = scope.tenantId;
  const ctx = auth.ctx;
  if (ctx.kind !== "service" && !(ctx.role && USER_ADMINS.has(ctx.role))) {
    return json(403, { error: "Only a system or tenant administrator can manage users." });
  }

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const body = await req.json().catch(() => ({})) as Record<string, any>;

  try {
    switch (body.action) {
      case "list": {
        const [{ data: members, error: mErr }, { data: assigns, error: aErr }] = await Promise.all([
          db.from("user_tenant_memberships").select("user_id, is_active, invited_at, last_login_at, tenant_roles:primary_role_id(role_name)").eq("tenant_id", tenantId),
          db.from("user_store_assignments").select("user_id, store_id, access_level, can_approve_pr, can_execute_emergency_po, can_adjust_safety_stock, can_perform_physical_count, expires_at").eq("tenant_id", tenantId),
        ]);
        if (mErr || aErr) throw new Error((mErr ?? aErr)!.message);
        const byUser = new Map((members ?? []).map((m: any) => [m.user_id, m]));
        const users = await tenantAuthUsers(db, tenantId, new Set(byUser.keys()));
        return json(200, {
          users: users.map((u) => {
            const m: any = byUser.get(u.id);
            const roleRow = Array.isArray(m?.tenant_roles) ? m.tenant_roles[0] : m?.tenant_roles;
            const meta = (u.app_metadata ?? {}) as Record<string, any>;
            return {
              user_id: u.id,
              email: u.email,
              display_name: (u.user_metadata?.full_name as string | undefined) || u.email,
              managed: Boolean(m),
              is_active: m ? m.is_active !== false : true,
              role: roleRow?.role_name ?? meta.live_retail_claims?.role ?? meta.role ?? null,
              claims_role: meta.live_retail_claims?.role ?? meta.role ?? null,
              invited_at: m?.invited_at ?? null,
              confirmed: Boolean(u.email_confirmed_at),
              last_sign_in_at: u.last_sign_in_at ?? null,
              stores: (assigns ?? []).filter((a: any) => a.user_id === u.id).map((a: any) => ({
                store_id: a.store_id, access_level: a.access_level, approve: a.can_approve_pr, emergency: a.can_execute_emergency_po,
                adjust_safety: a.can_adjust_safety_stock, count: a.can_perform_physical_count, expires_at: a.expires_at,
              })),
            };
          }).sort((a, b) => String(a.display_name).localeCompare(String(b.display_name))),
        });
      }

      case "invite": {
        const email = String(body.email ?? "").trim().toLowerCase();
        const role = String(body.role ?? "");
        const stores = (body.stores ?? []) as StoreAccess[];
        if (!EMAIL_RE.test(email)) return json(400, { error: "A valid email address is required." });
        if (!ROLES.has(role)) return json(400, { error: "Unknown role." });
        const storeErr = await validateStores(db, tenantId, stores);
        if (storeErr) return json(400, { error: storeErr });

        // Reuse an existing account with this email if there is one.
        let userId: string | null = null;
        for (let page = 1; page <= 50 && !userId; page++) {
          const { data, error } = await db.auth.admin.listUsers({ page, perPage: 1000 });
          if (error) throw new Error(error.message);
          userId = data.users.find((u) => u.email?.toLowerCase() === email)?.id ?? null;
          if (data.users.length < 1000) break;
        }
        let invited = false;
        if (userId) {
          const { data: u } = await db.auth.admin.getUserById(userId);
          const meta = (u?.user?.app_metadata ?? {}) as Record<string, any>;
          const other = meta.live_retail_claims?.tenant_id ?? meta.tenant_id;
          if (other && other !== tenantId) return json(409, { error: "This email already belongs to another organisation." });
        } else {
          const { data, error } = await db.auth.admin.inviteUserByEmail(email, {
            data: body.full_name ? { full_name: String(body.full_name).slice(0, 120) } : undefined,
            redirectTo: typeof body.redirect_to === "string" ? body.redirect_to : undefined,
          });
          if (error) return json(502, { error: `Invitation email could not be sent: ${error.message}` });
          userId = data.user.id;
          invited = true;
        }

        const roleId = await ensureTenantRole(db, tenantId, role);
        const { error: mErr } = await db.from("user_tenant_memberships").upsert({
          user_id: userId, tenant_id: tenantId, primary_role_id: roleId, is_active: true, invited_by: ctx.userId ?? null, invited_at: new Date().toISOString(),
        }, { onConflict: "user_id,tenant_id" });
        if (mErr) throw new Error(mErr.message);
        await replaceStores(db, tenantId, userId!, ctx.userId, stores);
        const issued = await issueClaims(db, userId!, tenantId);
        if (!issued.ok) throw new Error(issued.error);
        await audit(db, tenantId, ctx.userId, ctx.role, invited ? "User invited" : "User added", email, null, { role, stores });
        return json(200, { user_id: userId, invited });
      }

      case "update": {
        const userId = String(body.user_id ?? "");
        if (!UUID_RE.test(userId)) return json(400, { error: "user_id is required." });
        const { data: target } = await db.auth.admin.getUserById(userId);
        if (!target?.user) return json(404, { error: "User not found." });
        const tmeta = (target.user.app_metadata ?? {}) as Record<string, any>;
        const { data: current } = await db.from("user_tenant_memberships")
          .select("is_active, primary_role_id, tenant_roles:primary_role_id(role_name)").eq("user_id", userId).eq("tenant_id", tenantId).maybeSingle();
        const currentTenant = tmeta.live_retail_claims?.tenant_id ?? tmeta.tenant_id;
        if (!current && currentTenant !== tenantId) return json(404, { error: "User is not in this organisation." });
        const curRoleRow: any = Array.isArray(current?.tenant_roles) ? current?.tenant_roles[0] : current?.tenant_roles;
        const before = { role: curRoleRow?.role_name ?? tmeta.live_retail_claims?.role ?? tmeta.role ?? null, is_active: current?.is_active ?? true };

        const role = body.role === undefined ? before.role : String(body.role);
        const isActive = body.is_active === undefined ? before.is_active : Boolean(body.is_active);
        if (!role || !ROLES.has(role)) return json(400, { error: "Unknown role." });
        if (userId === ctx.userId && (!isActive || !USER_ADMINS.has(role))) {
          return json(400, { error: "You cannot remove your own administrator access. Ask another administrator." });
        }
        if (body.stores !== undefined) {
          const storeErr = await validateStores(db, tenantId, body.stores);
          if (storeErr) return json(400, { error: storeErr });
        }

        const roleId = await ensureTenantRole(db, tenantId, role);
        const { error: mErr } = await db.from("user_tenant_memberships").upsert({
          user_id: userId, tenant_id: tenantId, primary_role_id: roleId, is_active: isActive,
        }, { onConflict: "user_id,tenant_id" });
        if (mErr) throw new Error(mErr.message);
        if (body.stores !== undefined) await replaceStores(db, tenantId, userId, ctx.userId, body.stores as StoreAccess[]);

        // A deactivated user is signed out of SmartStock: claims removed and
        // the account blocked from new sessions.
        const { error: banErr } = await db.auth.admin.updateUserById(userId, { ban_duration: isActive ? "none" : "876000h" });
        if (banErr) throw new Error(banErr.message);
        const issued = await issueClaims(db, userId, tenantId);
        if (!issued.ok && isActive) throw new Error(issued.error);

        const action = before.is_active && !isActive ? "User deactivated" : !before.is_active && isActive ? "User reactivated" : "User access changed";
        await audit(db, tenantId, ctx.userId, ctx.role, action, target.user.email ?? userId, before, { role, is_active: isActive, stores: body.stores });
        return json(200, { user_id: userId, role, is_active: isActive });
      }

      default:
        return json(400, { error: "action must be list, invite or update" });
    }
  } catch (e) {
    console.error("[admin-users]", e);
    return json(500, { error: (e as Error).message });
  }
});
