// Supabase Edge Function: auth-store-claims
// JWT Store Claims Enrichment Function

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { requireAuth, authFailureResponse } from "../_shared/security/require-auth.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  // Callers: the service role (login hook / admin tooling), or a signed-in user
  // refreshing their OWN claims. Tenant access is only granted from an existing
  // user_tenant_memberships row; the request can never choose a tenant freely.
  const auth = await requireAuth(req, { allowService: true })
  if (!auth.ok && auth.status !== 403) return authFailureResponse(auth, corsHeaders)
  let callerUserId: string | null = null
  let isService = false
  if (auth.ok) {
    isService = auth.ctx.kind === 'service'
    callerUserId = auth.ctx.userId ?? null
  } else {
    // 403 = valid user whose account has no tenant yet; identify them directly.
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
    const anon = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!)
    const { data } = await anon.auth.getUser(token)
    if (!data?.user) return authFailureResponse(auth, corsHeaders)
    callerUserId = data.user.id
  }

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    const payload = await req.json()
    const { user_id, tenant_id } = payload

    if (!isService && user_id !== callerUserId) {
      return new Response(JSON.stringify({ error: 'Forbidden: users may only refresh their own claims' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 403
      })
    }

    if (!user_id || !tenant_id) {
      return new Response(JSON.stringify({ error: 'user_id and tenant_id are required' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 400
      })
    }

    const { data: assignments, error: assignError } = await supabase
      .from('user_store_assignments')
      .select('store_id, access_level, can_approve_pr, can_execute_emergency_po, can_adjust_safety_stock')
      .eq('user_id', user_id)
      .eq('tenant_id', tenant_id)

    if (assignError) throw assignError

    const { data: membership } = await supabase
      .from('user_tenant_memberships')
      .select('primary_role_id, tenant_roles:primary_role_id (role_name, can_view_all_stores, can_access_audit_log, can_view_financial_yield)')
      .eq('user_id', user_id)
      .eq('tenant_id', tenant_id)
      .maybeSingle()

    if (!membership) {
      return new Response(JSON.stringify({ error: 'Forbidden: user is not a member of this tenant' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 403
      })
    }

    const storeClaims = assignments?.map(a => ({
      store_id: a.store_id,
      level: a.access_level,
      perms: {
        approve: a.can_approve_pr,
        emergency: a.can_execute_emergency_po,
        adjust_safety: a.can_adjust_safety_stock
      }
    })) || []

    // supabase-js types an embedded relation as an array; at runtime a
    // many-to-one join returns a single object. Accept both.
    type RoleRow = { role_name?: string; can_view_all_stores?: boolean; can_access_audit_log?: boolean; can_view_financial_yield?: boolean }
    const rawRole = membership?.tenant_roles as unknown as RoleRow | RoleRow[] | null | undefined
    const roleRow: RoleRow | undefined = Array.isArray(rawRole) ? rawRole[0] : rawRole ?? undefined

    const claims = {
      tenant_id,
      role: roleRow?.role_name || 'floor_staff',
      stores: storeClaims,
      global_perms: {
        view_all: roleRow?.can_view_all_stores || false,
        audit: roleRow?.can_access_audit_log || false,
        financials: roleRow?.can_view_financial_yield || false
      },
      issued_at: Date.now()
    }

    const { error: updateError } = await supabase.auth.admin.updateUserById(
      user_id,
      { app_metadata: { tenant_id, role: claims.role, live_retail_claims: claims } }
    )

    if (updateError) throw updateError

    await supabase.from('audit_sessions').insert({
      tenant_id,
      user_id,
      session_type: 'login',
      user_agent: req.headers.get('user-agent') || 'system'
    })

    return new Response(JSON.stringify({
      status: 'claims_enriched',
      stores_assigned: storeClaims.length,
      role: claims.role
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 })

  } catch (error) {
    console.error('[auth-store-claims] Execution error:', error)
    return new Response(JSON.stringify({ error: (error as Error).message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 500
    })
  }
})
