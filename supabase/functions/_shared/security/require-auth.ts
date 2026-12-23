// /supabase/functions/_shared/security/require-auth.ts
//
// Shared authentication guard for Edge Functions that mutate data or call SAP.
//
// Two accepted caller classes:
//
//   user    - a Supabase-issued JWT (browser / mobile client). Verified with
//             `auth.getUser(token)`, which validates signature + expiry.
//   service - the service-role key or an explicitly configured internal token.
//             Used by cron/scheduler invocations only, and only for functions
//             that opt in via `allowService`.
//
// Anything else gets 401. No function should reach SAP without passing through
// this guard: an unauthenticated write endpoint lets anyone create SAP business
// documents, which is both a fraud vector and an uncontrolled Digital Access
// consumption vector.
//
// Tenant selection rule: a user's tenant comes from server-controlled claims
// only (app_metadata.live_retail_claims, then app_metadata). `user_metadata` is
// never trusted: any signed-in user can rewrite it for themselves with
// supabase.auth.updateUser(). The `x-tenant-id` header is never a
// source of truth for a user; it is only accepted when it matches the verified
// claim. Service callers may assert any tenant via that header.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

export interface AuthContext {
  kind: "user" | "service";
  userId?: string;
  tenantId: string;
  /** Verified tenant role from app_metadata.live_retail_claims (when enriched). */
  role?: string;
  /** Stores named in the claims, and whether the role covers all stores. */
  storeIds?: string[];
  allStores?: boolean;
}

export type AuthOutcome =
  | { ok: true; ctx: AuthContext }
  | { ok: false; status: number; error: string };

export interface RequireAuthOptions {
  /** Permit the service-role key (or INTERNAL_SERVICE_TOKEN) as a caller. */
  allowService?: boolean;
  /** Tenant for a service caller that asserts none. Empty = none. */
  defaultTenantId?: string;
}

const TENANT_MISMATCH_ERROR = "Forbidden: x-tenant-id does not match the authenticated tenant";

function unauthorized(error: string): AuthOutcome {
  return { ok: false, status: 401, error };
}

export async function requireAuth(
  req: Request,
  options: RequireAuthOptions = {},
): Promise<AuthOutcome> {
  const { allowService = false, defaultTenantId = "" } = options;

  const header = req.headers.get("Authorization") ?? req.headers.get("authorization");
  if (!header) return unauthorized("Unauthorized: missing Authorization header");

  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return unauthorized("Unauthorized: Authorization header must use the Bearer scheme");

  const token = match[1].trim();
  if (!token) return unauthorized("Unauthorized: empty bearer token");

  const assertedTenant = req.headers.get("x-tenant-id")?.trim() || undefined;

  // --- service-to-service -------------------------------------------------
  if (allowService) {
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const internalToken = Deno.env.get("INTERNAL_SERVICE_TOKEN") ?? "";

    const isService =
      (serviceKey.length > 0 && token === serviceKey) ||
      (internalToken.length > 0 && token === internalToken);

    if (isService) {
      // Service callers are trusted to assert the tenant they operate on.
      return {
        ok: true,
        ctx: { kind: "service", tenantId: assertedTenant ?? defaultTenantId },
      };
    }
  }

  // --- end user -----------------------------------------------------------
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  if (!url || !anonKey) {
    return { ok: false, status: 500, error: "Internal configuration error: auth backend unavailable" };
  }

  try {
    const client = createClient(url, anonKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data, error } = await client.auth.getUser(token);
    if (error || !data?.user) {
      return unauthorized("Unauthorized: invalid or expired token");
    }

    // Server-controlled claims are the only source of truth for a user's
    // tenant. A user without one has not been provisioned and is refused.
    const appMeta = (data.user.app_metadata ?? {}) as Record<string, unknown>;
    const claims = appMeta.live_retail_claims as
      | { tenant_id?: string; role?: string; stores?: { store_id?: string }[]; global_perms?: { view_all?: boolean } }
      | undefined;
    const verifiedTenant = claims?.tenant_id ?? (appMeta.tenant_id as string | undefined);
    if (!verifiedTenant) {
      return {
        ok: false,
        status: 403,
        error: "Forbidden: this account has not been assigned to a tenant by an administrator",
      };
    }

    // Defense in depth: a JWT for tenant A cannot assert tenant B via header.
    if (assertedTenant && assertedTenant !== verifiedTenant) {
      return { ok: false, status: 403, error: TENANT_MISMATCH_ERROR };
    }

    const role = claims?.role ?? (appMeta.role as string | undefined);

    return {
      ok: true,
      ctx: {
        kind: "user", userId: data.user.id, tenantId: verifiedTenant, role,
        storeIds: (claims?.stores ?? []).map((s) => String(s.store_id)),
        allStores: claims?.global_perms?.view_all === true,
      },
    };
  } catch {
    return unauthorized("Unauthorized: token verification failed");
  }
}

/**
 * Resolve the tenant an authenticated caller is allowed to operate on.
 *
 * Callers must pass only the asserted transport value (e.g. `x-tenant-id`).
 * Request-body `tenant_id` values are never passed here: for user callers the
 * body is ignored, and a service caller's asserted tenant is supplied via the
 * header. This prevents a body field from bypassing the verified claim check.
 */
export function resolveTenantScope(
  auth: AuthContext,
  assertedTenant?: string | null,
): { ok: true; tenantId: string } | { ok: false; status: 403; error: string } {
  const asserted = assertedTenant?.trim() || undefined;

  if (auth.kind === "service") {
    const tenantId = asserted ?? auth.tenantId;
    // A service call must name its tenant: there is no default tenant.
    if (!tenantId || !UUID_RE.test(tenantId)) {
      return { ok: false, status: 403, error: "Forbidden: service calls must assert a valid x-tenant-id" };
    }
    return { ok: true, tenantId };
  }

  if (asserted && asserted !== auth.tenantId) {
    return { ok: false, status: 403, error: TENANT_MISMATCH_ERROR };
  }

  return { ok: true, tenantId: auth.tenantId };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ADMIN_ROLES = new Set(["integration_admin", "system_admin", "tenant_admin", "admin"]);

/** Roles that may approve operational decisions for a store. */
export const MANAGER_ROLES = new Set(["store_manager", "district_manager", "regional_manager", "system_admin", "tenant_admin", "admin"]);
/** Roles that plan replenishment (stage requisitions) without approving them. */
export const PLANNER_ROLES = new Set([...MANAGER_ROLES, "buyer", "supply_chain"]);

/** True for service callers and users holding one of `roles`. */
export function hasRole(ctx: AuthContext, roles: Set<string>): boolean {
  return ctx.kind === "service" || (!!ctx.role && roles.has(ctx.role));
}

/**
 * Guard for operations that can change SAP connection configuration.
 * Fails closed: an unverified or unenriched role is never treated as admin.
 */
export function requireAdmin(
  ctx: AuthContext,
): { ok: true } | { ok: false; status: 403; error: string } {
  if (!ctx.role || !ADMIN_ROLES.has(ctx.role)) {
    return {
      ok: false,
      status: 403,
      error: "Forbidden: an integration/system admin role is required to change SAP connection configuration",
    };
  }
  return { ok: true };
}

/** Standard 401/403 response body for a failed guard check. */
export function authFailureResponse(
  outcome: Extract<AuthOutcome, { ok: false }>,
  corsHeaders: Record<string, string>,
): Response {
  return new Response(
    JSON.stringify({ error: outcome.error }),
    { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: outcome.status },
  );
}

/**
 * Guard for internal endpoints (cron jobs, workers, function-to-function
 * calls). Only the service-role key or INTERNAL_SERVICE_TOKEN is accepted;
 * signed-in end users are refused.
 */
export async function requireServiceCaller(req: Request): Promise<AuthOutcome> {
  const outcome = await requireAuth(req, { allowService: true });
  if (!outcome.ok) return outcome;
  if (outcome.ctx.kind !== "service") {
    return { ok: false, status: 403, error: "Forbidden: internal endpoint, service credentials required" };
  }
  return outcome;
}

/** True when the caller may perform tenant administration (users, GDPR, seeding). */
export function isAdmin(ctx: AuthContext): boolean {
  return ctx.kind === "service" || (!!ctx.role && ADMIN_ROLES.has(ctx.role));
}

/** Service callers, administrators, network-wide roles, or staff of that store. */
export function canAccessStore(ctx: AuthContext, storeId: string | null | undefined): boolean {
  if (ctx.kind === "service" || isAdmin(ctx) || ctx.allStores) return true;
  return !!storeId && (ctx.storeIds ?? []).includes(storeId);
}

export const STORE_REFUSAL = "Forbidden: you do not have access to this store";

/**
 * Guard for jobs the scheduler runs. An administrator may also start one by
 * hand; other signed-in users may not.
 */
export function systemOrAdminOnly(ctx: AuthContext, corsHeaders: Record<string, string>): Response | null {
  return isAdmin(ctx)
    ? null
    : authFailureResponse({ ok: false, status: 403, error: "Forbidden: only the system or an administrator can run this" }, corsHeaders);
}
