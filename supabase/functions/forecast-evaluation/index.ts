// Supabase Edge Function: forecast-evaluation
// Measures matured forecasts against actual sales. A model is only as good as
// its out-of-sample record; DRIFT blocks its use in auto-replenishment.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { fetchPagedRows } from "../_shared/utils/pagination.ts"
import { requireAuth, authFailureResponse, resolveTenantScope } from "../_shared/security/require-auth.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

const WAPE_DRIFT_THRESHOLD = 0.35
const P90_COVERAGE_FLOOR = 0.80
const MAX_GROUPS = 200

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  })
}

interface ForecastRow {
  store_id: string;
  material_id: string;
  material_sku?: string;
  forecast_date: string;
  model_version: string;
  p10_qty?: number | null;
  p50_qty: number;
  p90_qty: number;
}

interface Metrics {
  wape: number;
  bias: number;
  p10Coverage: number;
  p50Coverage: number;
  p90Coverage: number;
  pinballLoss: number;
  intervalWidth: number;
  sampleDays: number;
}

function measure(rows: ForecastRow[], actualByDate: Map<string, number>): Metrics | null {
  if (!rows.length) return null
  let absError = 0
  let signedError = 0
  let actualTotal = 0
  let p10Hits = 0
  let p50Hits = 0
  let p90Hits = 0
  let p10Samples = 0
  let pinball = 0
  let intervalWidth = 0
  let intervalSamples = 0

  for (const row of rows) {
    const actual = actualByDate.get(row.forecast_date) ?? 0
    const p10 = row.p10_qty === null || row.p10_qty === undefined ? null : Number(row.p10_qty)
    const p50 = Number(row.p50_qty)
    const p90 = Number(row.p90_qty)
    absError += Math.abs(actual - p50)
    signedError += p50 - actual
    actualTotal += actual
    if (actual <= p50) p50Hits++
    if (actual <= p90) p90Hits++
    if (p10 !== null && Number.isFinite(p10)) {
      p10Samples++
      if (actual <= p10) p10Hits++
      pinball += (
        pinballLoss(actual, p10, 0.1) +
        pinballLoss(actual, p50, 0.5) +
        pinballLoss(actual, p90, 0.9)
      ) / 3
      intervalWidth += p90 - p10
      intervalSamples++
    }
  }

  const wape = actualTotal > 0
    ? absError / actualTotal
    : (absError > 0 ? 1 : 0)
  const bias = actualTotal > 0 ? signedError / actualTotal : 0
  return {
    wape: Number(wape.toFixed(4)),
    bias: Number(bias.toFixed(4)),
    p10Coverage: p10Samples ? Number((p10Hits / p10Samples).toFixed(4)) : 0,
    p50Coverage: Number((p50Hits / rows.length).toFixed(4)),
    p90Coverage: Number((p90Hits / rows.length).toFixed(4)),
    pinballLoss: intervalSamples ? Number((pinball / intervalSamples).toFixed(4)) : 0,
    intervalWidth: intervalSamples ? Number((intervalWidth / intervalSamples).toFixed(3)) : 0,
    sampleDays: rows.length,
  }
}

function pinballLoss(actual: number, predicted: number, q: number): number {
  return actual >= predicted ? q * (actual - predicted) : (1 - q) * (predicted - actual)
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  const auth = await requireAuth(req, { allowService: true })
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)
  const scope = resolveTenantScope(auth.ctx, req.headers.get('x-tenant-id'))
  if (!scope.ok) return authFailureResponse(scope, corsHeaders)
  const tenantId = scope.tenantId

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )
    const today = new Date().toISOString().split('T')[0]

    // Page the matured set: PostgREST caps a response (~1000 rows by default),
    // so a single `.limit(5000)` silently evaluates only the first slice.
    const maturedResult = await fetchPagedRows<ForecastRow>((from, to) =>
      supabase
        .from('demand_forecasts')
        .select('store_id, material_id, forecast_date, model_version, p10_qty, p50_qty, p90_qty')
        .eq('tenant_id', tenantId)
        .lt('forecast_date', today)
        .order('forecast_date', { ascending: true })
        .order('store_id', { ascending: true })
        .order('material_id', { ascending: true })
        .order('model_version', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to)
    )
    const matured = maturedResult.rows

    const groups = new Map<string, ForecastRow[]>()
    for (const row of matured) {
      const key = `${row.store_id}|${row.material_id}|${row.model_version}`
      const list = groups.get(key) ?? []
      list.push(row)
      groups.set(key, list)
    }

    const materialIds = Array.from(new Set(
      Array.from(groups.values()).flatMap((rows) => rows.map((r) => r.material_id)),
    ))
    const skuByMaterial = new Map<string, string>()
    // `.in()` accepts a bounded list; chunk instead of slicing, otherwise
    // materials beyond 500 are silently treated as "insufficient data".
    for (let i = 0; i < materialIds.length; i += 500) {
      const chunk = materialIds.slice(i, i + 500)
      const { data: materials } = await supabase
        .from('material_master')
        .select('id, sku')
        .eq('tenant_id', tenantId)
        .in('id', chunk)
      for (const m of materials ?? []) skuByMaterial.set(m.id, m.sku)
    }

    let evaluated = 0
    let drifted = 0
    let insufficient = 0
    const summaries: any[] = []

    for (const [key, rows] of Array.from(groups.entries()).slice(0, MAX_GROUPS)) {
      const [storeId, materialId, modelVersion] = key.split('|')
      const sku = skuByMaterial.get(materialId)
      if (!sku) {
        insufficient++
        continue
      }

      const firstDate = rows.reduce((a, r) => (r.forecast_date < a ? r.forecast_date : a), rows[0].forecast_date)
      const lastDate = rows.reduce((a, r) => (r.forecast_date > a ? r.forecast_date : a), rows[0].forecast_date)
      const salesResult = await fetchPagedRows<{ created_at: string; quantity: number }>((from, to) =>
        supabase
          .from('inventory_movements')
          .select('created_at, quantity')
          .eq('tenant_id', tenantId)
          .eq('store_id', storeId)
          .eq('sku', sku)
          .eq('movement_type', 'SALE')
          .gte('created_at', `${firstDate}T00:00:00Z`)
          .lte('created_at', `${lastDate}T23:59:59Z`)
          .order('created_at', { ascending: true })
          .order('movement_id', { ascending: true })
          .range(from, to)
      )
      const sales = salesResult.rows

      const actualByDate = new Map<string, number>()
      for (const sale of sales ?? []) {
        const date = String(sale.created_at).split('T')[0]
        actualByDate.set(date, (actualByDate.get(date) ?? 0) + Math.abs(Number(sale.quantity ?? 0)))
      }
      if (!actualByDate.size) {
        insufficient++
        continue
      }

      const metrics = measure(rows, actualByDate)
      if (!metrics) {
        insufficient++
        continue
      }
      const drift = metrics.wape > WAPE_DRIFT_THRESHOLD || metrics.p90Coverage < P90_COVERAGE_FLOOR

      const { error: upsertError } = await supabase.from('forecast_accuracy').upsert({
        tenant_id: tenantId,
        store_id: storeId,
        material_id: materialId,
        evaluation_date: today,
        model_version: modelVersion,
        sample_days: metrics.sampleDays,
        wape: metrics.wape,
        bias: metrics.bias,
        p10_coverage: metrics.p10Coverage,
        p50_coverage: metrics.p50Coverage,
        p90_coverage: metrics.p90Coverage,
        pinball_loss: metrics.pinballLoss,
        interval_width: metrics.intervalWidth,
        status: drift ? 'DRIFT' : 'MEASURED',
        note: drift
          ? `WAPE ${metrics.wape} / P90 coverage ${metrics.p90Coverage} breached thresholds for auto-replenishment.`
          : 'Forecast within accuracy thresholds.',
        measured_at: new Date().toISOString(),
      }, {
        onConflict: 'tenant_id,store_id,material_id,evaluation_date,model_version',
      })
      if (upsertError) throw upsertError
      evaluated++
      if (drift) drifted++
      if (summaries.length < 10) summaries.push({
        store_id: storeId, material_id: materialId, model_version: modelVersion, ...metrics, drift,
      })
    }

    return json({
      status: 'completed',
      tenant_id: tenantId,
      groups_seen: groups.size,
      groups_skipped: Math.max(0, groups.size - MAX_GROUPS),
      history_truncated: maturedResult.truncated,
      evaluated,
      drifted,
      insufficient_data: insufficient,
      thresholds: { wape: WAPE_DRIFT_THRESHOLD, p90Coverage: P90_COVERAGE_FLOOR },
      sample: summaries,
    })
  } catch (err) {
    console.error('[forecast-evaluation] error:', err)
    return json({ error: (err as Error).message }, 500)
  }
})
