// Supabase Edge Function: auth-store-claims
// JWT Store Claims Enrichment Function

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { requireAuth, authFailureResponse } from "../_shared/security/require-auth.ts"
import { issueClaims } from "../_shared/auth/claims.ts"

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

    const issued = await issueClaims(supabase, user_id, tenant_id)
    if (!issued.ok) {
      return new Response(JSON.stringify({ error: issued.error }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: issued.status
      })
    }

    await supabase.from('audit_sessions').insert({
      tenant_id,
      user_id,
      session_type: 'login',
      user_agent: req.headers.get('user-agent') || 'system'
    })

    return new Response(JSON.stringify({
      status: 'claims_enriched',
      stores_assigned: issued.stores,
      role: issued.role
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 })

  } catch (error) {
    console.error('[auth-store-claims] Execution error:', error)
    return new Response(JSON.stringify({ error: (error as Error).message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 500
    })
  }
})
