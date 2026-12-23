// Supabase Edge Function: contextual-sync
// Refresh weather, holiday and promotion context used by the planning engine.
//
// Weather and calendar ingestion is delegated to `_shared/context/ingest.ts`,
// which writes the vintage-aware context lake and the legacy caches. Open-Meteo
// and OpenHolidays are keyless; promotions still require a verified feed.
//
// Honesty rule: no signal is fabricated. Missing API keys or failed upstream
// calls leave the cache empty; the planning engine reports those factors as
// UNAVAILABLE instead of applying an invented multiplier.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { systemOrAdminOnly, requireAuth, authFailureResponse, resolveTenantScope } from "../_shared/security/require-auth.ts"
import { ingestHolidays, ingestWeather } from "../_shared/context/ingest.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

interface SyncSummary {
  weather: string;
  holidays: string;
  promotions: string;
  warnings: string[];
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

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
    const syncType: string = payload.sync_type || 'all'
    const summary: SyncSummary = { weather: 'skipped', holidays: 'skipped', promotions: 'skipped', warnings: [] }

    if (syncType === 'all' || syncType === 'weather') {
      summary.weather = await syncWeather(supabase, tenantId, summary.warnings)
    }
    if (syncType === 'all' || syncType === 'holidays') {
      summary.holidays = await syncHolidays(supabase, tenantId, summary.warnings)
    }
    if (syncType === 'all' || syncType === 'promotions') {
      summary.promotions = await syncPromotions(supabase, tenantId, summary.warnings)
    }

    return new Response(JSON.stringify({
      status: 'completed',
      tenant_id: tenantId,
      sync_type: syncType,
      summary,
      timestamp: new Date().toISOString(),
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 })
  } catch (error) {
    console.error('[contextual-sync] Execution error:', error)
    return new Response(JSON.stringify({ error: (error as Error).message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 500,
    })
  }
})

async function syncWeather(supabase: any, tenantId: string, warnings: string[]): Promise<string> {
  const result = await ingestWeather(supabase, tenantId, { forecastDays: 16 })
  warnings.push(...result.warnings.slice(0, 5))
  if (result.rowsWritten > 0) return `synced:${result.rowsWritten}`
  return result.storesProcessed > 0 ? 'no_data' : 'no_geocoded_stores'
}

async function syncHolidays(supabase: any, tenantId: string, warnings: string[]): Promise<string> {
  const result = await ingestHolidays(supabase, tenantId, { includeSchool: true, includePayday: true })
  warnings.push(...result.warnings.slice(0, 5))
  return result.rowsWritten > 0 ? `synced:${result.rowsWritten}` : 'no_data'
}

/**
 * Promotions can only be synced when a verified feed is configured. Otherwise
 * the function audits existing rows and flags stale data instead of claiming
 * a successful sync.
 */
async function syncPromotions(supabase: any, tenantId: string, warnings: string[]): Promise<string> {
  const feedUrl = Deno.env.get('PROMOTION_FEED_URL')
  const { data: active, error } = await supabase
    .from('promotional_calendar')
    .select('id, synced_from_erp_at, valid_to')
    .eq('tenant_id', tenantId)
    .eq('is_active', true)
  if (error) throw error

  const stale = (active ?? []).filter((p: any) => {
    if (!p.synced_from_erp_at) return true
    return Date.now() - new Date(p.synced_from_erp_at).getTime() > 7 * 86400000
  })
  if (stale.length) warnings.push(`${stale.length} active promotion rows are stale or never synced; promo factor will be ignored.`)

  if (!feedUrl) {
    warnings.push('PROMOTION_FEED_URL not configured; no promotion rows written (factor will be UNAVAILABLE/STALE).')
    return 'not_configured'
  }

  const { data: config } = await supabase
    .from('erp_configurations')
    .select('id')
    .eq('tenant_id', tenantId)
    .eq('connection_status', 'active')
    .limit(1)
    .maybeSingle()
  if (!config?.id) {
    warnings.push('No active ERP configuration; promotion sync skipped.')
    return 'no_erp_config'
  }

  try {
    const response = await fetch(feedUrl)
    if (!response.ok) {
      warnings.push(`Promotion feed returned HTTP ${response.status}.`)
      return 'upstream_error'
    }
    const items = await response.json() as any[]
    if (!Array.isArray(items)) {
      warnings.push('Promotion feed did not return an array.')
      return 'invalid_feed'
    }

    let written = 0
    for (const item of items) {
      if (!item.erp_promotion_id || !item.sku || !item.valid_from || !item.valid_to) continue
      const { data: material } = await supabase
        .from('material_master')
        .select('id')
        .eq('tenant_id', tenantId)
        .eq('sku', item.sku)
        .maybeSingle()
      if (!material?.id) continue

      const { error: upsertError } = await supabase.from('promotional_calendar').upsert({
        tenant_id: tenantId,
        erp_config_id: config.id,
        material_id: material.id,
        store_id: item.store_id ?? null,
        erp_promotion_id: item.erp_promotion_id,
        erp_condition_record: item.erp_condition_record ?? null,
        promotion_name: item.promotion_name ?? item.erp_promotion_id,
        promotion_type: item.promotion_type ?? 'SAP_PROMOTION',
        valid_from: item.valid_from,
        valid_to: item.valid_to,
        discount_pct: item.discount_pct ?? null,
        uplift_factor: item.uplift_factor ?? 1.0,
        is_active: item.is_active !== false,
        synced_from_erp_at: new Date().toISOString(),
      }, { onConflict: 'tenant_id,erp_promotion_id,material_id,store_id' })
      if (!upsertError) written++
    }
    return written ? `synced:${written}` : 'no_valid_rows'
  } catch (err) {
    warnings.push(`Promotion feed failed: ${(err as Error).message}`)
    return 'upstream_error'
  }
}
