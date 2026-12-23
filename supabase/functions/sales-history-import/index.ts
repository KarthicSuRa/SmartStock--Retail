// Supabase Edge Function: sales-history-import
// Loads daily sales from before go-live as demand history. Never touches stock.
// Body: { store_id, csv } or { store_id, rows: [...] }, plus dry_run.
// All rows are valid or nothing is written.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { parseCsv, validateRows } from "../_shared/demand/history-import.ts"
import { loadStoreTimeZone, localDate } from "../_shared/demand/sales-history.ts"
import { authFailureResponse, isAdmin, requireAuth, resolveTenantScope } from "../_shared/security/require-auth.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ error: 'Use POST' }, 405)

  const auth = await requireAuth(req, { allowService: true })
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)
  if (!isAdmin(auth.ctx)) return json({ error: 'Forbidden: an administrator must import sales history' }, 403)
  const scope = resolveTenantScope(auth.ctx, req.headers.get('x-tenant-id'))
  if (!scope.ok) return authFailureResponse(scope, corsHeaders)
  const tenantId = scope.tenantId

  try {
    const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
    const payload = await req.json().catch(() => ({}))
    const storeId = String(payload.store_id ?? '')
    const { data: store, error: storeError } = await supabase
      .from('stores').select('id').eq('tenant_id', tenantId).eq('id', storeId).maybeSingle()
    if (storeError || !store) return json({ error: 'store_id is not a store of this tenant' }, 422)

    const timeZone = await loadStoreTimeZone(supabase, tenantId, storeId)
    const input = typeof payload.csv === 'string' ? parseCsv(payload.csv) : Array.isArray(payload.rows) ? payload.rows : []
    const { rows, errors } = validateRows(input, localDate(new Date(), timeZone))
    if (errors.length) return json({ error: 'Nothing was imported', errors }, 422)

    const skus = [...new Set(rows.map((r) => r.sku))]
    const materialBySku = new Map<string, string>()
    for (let i = 0; i < skus.length; i += 200) {
      const { data, error } = await supabase
        .from('material_master').select('id, sku').eq('tenant_id', tenantId).in('sku', skus.slice(i, i + 200))
      if (error) throw error
      for (const m of data ?? []) materialBySku.set(m.sku, m.id)
    }
    const unknown = skus.filter((sku) => !materialBySku.has(sku))
    if (unknown.length) {
      return json({ error: 'Nothing was imported: unknown SKUs', unknown_skus: unknown.slice(0, 50), count: unknown.length }, 422)
    }

    const dates = rows.map((r) => r.date).sort()
    const summary = { rows: rows.length, items: skus.length, first_date: dates[0], last_date: dates[dates.length - 1], time_zone: timeZone }
    if (payload.dry_run === true) return json({ status: 'dry_run', ...summary })

    const importedAt = new Date().toISOString()
    // One statement, so the request is applied completely or not at all.
    const { error } = await supabase.from('historical_daily_sales').upsert(
      rows.map((r) => ({
        tenant_id: tenantId,
        store_id: storeId,
        material_id: materialBySku.get(r.sku),
        sale_date: r.date,
        units_sold: r.units_sold,
        units_returned: r.units_returned,
        imported_at: importedAt,
      })),
      { onConflict: 'tenant_id,store_id,material_id,sale_date' },
    )
    if (error) throw error
    return json({ status: 'imported', ...summary })
  } catch (err) {
    console.error('[sales-history-import] error:', err)
    return json({ error: (err as Error).message }, 500)
  }
})
