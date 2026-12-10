// Supabase Edge Function: gdpr-delete
// GDPR Right to Erasure / User Anonymization Endpoint

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { GDPRManager } from "../_shared/security/gdpr-manager.ts"
import { requireAuth, resolveTenantScope, authFailureResponse, isAdmin } from "../_shared/security/require-auth.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  const auth = await requireAuth(req, { allowService: true })
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)
  const scope = resolveTenantScope(auth.ctx, req.headers.get('x-tenant-id'))
  if (!scope.ok) return authFailureResponse(scope, corsHeaders)
  if (!isAdmin(auth.ctx)) {
    return new Response(JSON.stringify({ error: 'Forbidden: a tenant administrator role is required for GDPR erasure' }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 403
    })
  }

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    const payload = await req.json()
    const { user_id, reason } = payload
    const admin_user_id = auth.ctx.userId ?? payload.admin_user_id
    const tenantId = scope.tenantId

    // The account being erased must belong to the caller's tenant.
    if (user_id) {
      const { data: target } = await supabase.auth.admin.getUserById(user_id)
      const meta = (target?.user?.app_metadata ?? {}) as Record<string, any>
      const targetTenant = meta.live_retail_claims?.tenant_id ?? meta.tenant_id
      if (!target?.user || targetTenant !== tenantId) {
        return new Response(JSON.stringify({ error: 'User not found in this tenant' }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
          status: 404
        })
      }
    }

    if (!user_id || !admin_user_id) {
      return new Response(JSON.stringify({ error: 'user_id and admin_user_id are required' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 400
      })
    }

    const gdpr = new GDPRManager(supabase)
    const anonymizedMarker = await gdpr.anonymizeUser(tenantId, user_id, admin_user_id, reason || 'GDPR Erasure Request')

    await supabase.auth.admin.updateUserById(user_id, {
      ban_duration: '876000h'
    })

    return new Response(JSON.stringify({
      status: 'erased',
      user_id,
      tenant_id: tenantId,
      anonymized_marker: anonymizedMarker,
      message: 'User identity anonymized across all audit logs while preserving financial integrity.'
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 })

  } catch (error) {
    console.error('[gdpr-delete] Execution error:', error)
    return new Response(JSON.stringify({ error: (error as Error).message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 500
    })
  }
})
