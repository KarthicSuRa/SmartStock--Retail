// Supabase Edge Function: context-ingest
//
// Manual/scheduled entry point for the context lake. Weather (Open-Meteo),
// public and school holidays (OpenHolidays; Rijksoverheid for Dutch schools) and payday dates
// are ingested here; promotions remain in `contextual-sync` because they need a
// verified ERP feed.
//
// Scheduled invocation (service role):
//   POST /functions/v1/context-ingest
//   { "sync_type": "all", "backfill_days": 365 }
//
// This function never writes commercial uplift. Providers write facts; a
// business user configures uplift in `context_calendar_events`.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { systemOrAdminOnly, requireAuth, authFailureResponse, resolveTenantScope } from "../_shared/security/require-auth.ts"
import { ingestHolidays, ingestWeather } from "../_shared/context/ingest.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  })
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ error: 'Method Not Allowed' }, 405)

  const auth = await requireAuth(req, { allowService: true })
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)
  const notAllowed = systemOrAdminOnly(auth.ctx, corsHeaders);
  if (notAllowed) return notAllowed;
  const scope = resolveTenantScope(auth.ctx, req.headers.get('x-tenant-id'))
  if (!scope.ok) return authFailureResponse(scope, corsHeaders)
  const tenantId = scope.tenantId

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )
    const payload = await req.json().catch(() => ({}))
    const syncType = String(payload.sync_type ?? 'all')
    const forecastDays = Math.min(16, Math.max(1, Number(payload.forecast_days ?? 16)))
    const backfillDays = Math.min(730, Math.max(0, Number(payload.backfill_days ?? 0)))
    const storeIds: string[] | undefined = Array.isArray(payload.store_ids)
      ? payload.store_ids.map(String)
      : undefined

    const results: Record<string, unknown> = {}
    if (syncType === 'all' || syncType === 'weather') {
      results.weather = await ingestWeather(supabase, tenantId, {
        forecastDays,
        backfillDays,
        storeIds,
      })
    }
    if (syncType === 'all' || syncType === 'holidays') {
      results.holidays = await ingestHolidays(supabase, tenantId, {
        includeSchool: payload.include_school !== false,
        includePayday: payload.include_payday !== false,
        validFrom: payload.valid_from,
        validTo: payload.valid_to,
      })
    }

    const warnings = Object.values(results)
      .flatMap((result: any) => Array.isArray(result?.warnings) ? result.warnings : [])
      .slice(0, 20)

    return json({
      status: 'completed',
      tenant_id: tenantId,
      sync_type: syncType,
      results,
      warnings,
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    console.error('[context-ingest] error:', error)
    return json({ error: (error as Error).message }, 500)
  }
})
