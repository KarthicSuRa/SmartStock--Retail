// Supabase Edge Function: demand-forecast
// Generates P10/P50/P90/P95 store-material demand forecasts with a
// rolling-origin backtest, and persists both for later accuracy measurement.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import {
  ContextFeature, forecastDemand,
} from "../_shared/forecast/baseline-forecaster.ts"
import { ContextMultipliers, ContextualResult } from "../_shared/reorder-engine/context-multipliers.ts"
import { buildDailyHistory, fetchDailySales, fetchStockoutDays, lastCompleteDay, loadStoreTimeZone } from "../_shared/demand/sales-history.ts"
import { runPlanningBatch } from '../_shared/planning/batch.ts'
import { systemOrAdminOnly, requireAuth, authFailureResponse, resolveTenantScope } from "../_shared/security/require-auth.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

// Annual seasonality needs roughly a year of history. The query is paged, so
// this is a bounded number of round trips rather than one silent 1000-row cut.
const HISTORY_DAYS = 400
const DEFAULT_HORIZON = 14

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  })
}

function iso(date: Date): string {
  return date.toISOString().split('T')[0]
}

function addDays(dateStr: string, days: number): string {
  return iso(new Date(new Date(`${dateStr}T00:00:00Z`).getTime() + days * 86400000))
}

/** Forecasts one store × item and stores the result. */
async function forecastItem(
  supabase: any,
  tenantId: string,
  storeId: string,
  materialId: string,
  horizonDays: number,
): Promise<Response> {
  const { data: material } = await supabase
    .from('material_master')
    .select('id, sku')
    .eq('id', materialId)
    .eq('tenant_id', tenantId)
    .maybeSingle()
  if (!material?.sku) return json({ error: 'material not found for this tenant' }, 404)

  // Sales come from inventory_events (SALE minus SALE_REVERSAL), where POS,
  // PWA and SAP land; complete store-local days only, ending yesterday.
  const timeZone = await loadStoreTimeZone(supabase, tenantId, storeId)
  const until = lastCompleteDay(timeZone)
  const since = new Date(until.getTime() + 1 - HISTORY_DAYS * 86400000)
  const q = { tenantId, locationId: storeId, materialId, since, timeZone }
  const [{ byDate, truncated }, stockoutDays] = await Promise.all([
    fetchDailySales(supabase, { ...q, until }),
    fetchStockoutDays(supabase, q),
  ])
  // Days without sales are zero-demand days, not missing data. History
  // starts at the first sale so a newly listed item is not padded with zeros.
  const firstSale = [...byDate.entries()].filter(([, v]) => v > 0).map(([d]) => d).sort()[0]
  const history = firstSale
    ? buildDailyHistory(byDate, stockoutDays, new Date(`${firstSale}T00:00:00Z`), until)
    : []
  if (truncated) console.warn('[demand-forecast] sales history truncated at the page limit')

  if (history.length < 14) {
    return json({
      status: 'insufficient_data',
      error: 'At least 14 days of sales history are required before a forecast is trusted.',
      days: history.length,
      history_starts: firstSale ?? null,
    }, 422)
  }

  // Context factors are built for the whole evaluation span (history plus
  // horizon) so the model can remove past promotions/weather from the level
  // and the backtest sees the same features production will use. Missing
  // signals stay neutral and are reported, never invented.
  const context = new ContextMultipliers(supabase)
  const firstHistoryDate = history[0].date
  const lastHistoryDate = history[history.length - 1].date
  const contextEnd = addDays(lastHistoryDate, horizonDays)
  const contextDates: Date[] = []
  for (let d = 0; d <= HISTORY_DAYS + 120; d++) {
    const date = addDays(firstHistoryDate, d)
    if (date > contextEnd) break
    contextDates.push(new Date(`${date}T00:00:00Z`))
  }

  const contextResults = await context.calculateRange({
    tenantId,
    storeId,
    materialId,
    dates: contextDates,
  })

  const features: ContextFeature[] = []
  let appliedWeather = 0
  let appliedPromotion = 0
  let appliedCalendar = 0
  for (const [date, result] of contextResults) {
    const factor = result as ContextualResult
    if (factor.dataQuality.weather === 'APPLIED') appliedWeather++
    if (factor.dataQuality.promotion === 'APPLIED') appliedPromotion++
    if (factor.dataQuality.holiday === 'APPLIED') appliedCalendar++
    features.push({
      date,
      weather: factor.weatherMultiplier,
      holiday: factor.holidayMultiplier,
      promotion: factor.promotionMultiplier,
      localEvent: factor.localEventMultiplier,
    })
  }

  const forecast = forecastDemand({ history, features, horizonDays })
  const today = new Date().toISOString().split('T')[0]

  const rows = forecast.points.map((p) => ({
    tenant_id: tenantId,
    store_id: storeId,
    material_id: materialId,
    forecast_date: p.date,
    horizon_days: p.horizonDays,
    model_version: forecast.modelVersion,
    p10_qty: p.p10,
    p50_qty: p.p50,
    p90_qty: p.p90,
    p95_qty: p.p95,
    interval_calibration: forecast.diagnostics.quantileOffsets.p90,
    is_cold_start: history.length < 56,
    feature_snapshot: {
      level: p.level,
      weekday_factor: p.weekdayFactor,
      trend_factor: p.trendFactor,
      annual_factor: p.annualFactor,
      context_factor: p.contextFactor,
      uncertainty_multiplier: forecast.diagnostics.uncertaintyMultiplier,
      annual_seasonality_enabled: forecast.diagnostics.annualSeasonalityEnabled,
      quantile_offsets: forecast.diagnostics.quantileOffsets,
    },
  }))
  const { error: upsertError } = await supabase
    .from('demand_forecasts')
    .upsert(rows, {
      onConflict: 'tenant_id,store_id,material_id,forecast_date,model_version',
    })
  if (upsertError) throw upsertError

  const backtest = forecast.backtest
  // Trust is judged on weekly totals (lead-time-gate.ts). The daily backtest
  // is still stored for the other metrics.
  const gate = forecast.leadTime
  if (backtest) {
    const drift = gate !== null && (!gate.passed || gate.p90Coverage < 0.8)
    const { error: accuracyError } = await supabase.from('forecast_accuracy').upsert({
      tenant_id: tenantId,
      store_id: storeId,
      material_id: materialId,
      evaluation_date: today,
      model_version: forecast.modelVersion,
      sample_days: gate?.sampleDays ?? backtest.sampleDays,
      // Null without enough weeks, so the reorder engine cannot trust it.
      backtest_wape: gate?.wape ?? null,
      backtest_bias: backtest.bias,
      backtest_p90_coverage: gate?.p90Coverage ?? null,
      backtest_pinball_loss: backtest.pinballLoss,
      backtest_mase: backtest.mase,
      status: drift ? 'DRIFT' : 'PENDING',
      note: !gate
        ? 'Not enough sales history to judge weekly totals; do not use for automation yet.'
        : drift
        ? `Do not use for automation: ${gate.passed ? 'P90 coverage below 0.8' : gate.reason}.`
        : 'Backtest passed; awaiting matured forecast measurements.',
    }, {
      onConflict: 'tenant_id,store_id,material_id,evaluation_date,model_version',
    })
    if (accuracyError) throw accuracyError
  }

  return json({
    status: 'completed',
    tenant_id: tenantId,
    store_id: storeId,
    material_id: materialId,
    model_version: forecast.modelVersion,
    diagnostics: {
      ...forecast.diagnostics,
      context_applied: {
        weather_days: appliedWeather,
        calendar_days: appliedCalendar,
        promotion_days: appliedPromotion,
      },
    },
    backtest: backtest ?? { status: 'insufficient_data' },
    lead_time_gate: gate ?? { status: 'insufficient_data' },
    forecast_points: forecast.points.length,
    first_points: forecast.points.slice(0, 7),
  })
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
    const storeId: string | undefined = payload.store_id
    const materialId: string | undefined = payload.material_id
    const horizonDays = Math.min(90, Math.max(1, Number(payload.horizon_days ?? DEFAULT_HORIZON)))

    if (payload.mode === 'batch') {
      if (auth.ctx.kind !== 'service') return json({ error: 'Batch runs are for the scheduler only' }, 403)
      return json(await runPlanningBatch(supabase, { tenantId, job: 'forecast', limit: payload.limit }, async (item) => {
        const res = await forecastItem(supabase, tenantId, item.store_id, item.material_id, DEFAULT_HORIZON)
        // 422 is too little sales history: nothing to retry today.
        if (!res.ok && res.status !== 422) throw new Error(`forecast failed: ${(await res.json()).error}`)
      }))
    }

    if (!storeId || !materialId) {
      return json({ error: 'store_id and material_id are required' }, 422)
    }

    return await forecastItem(supabase, tenantId, storeId, materialId, horizonDays)

  } catch (err) {
    console.error('[demand-forecast] error:', err)
    return json({ error: (err as Error).message }, 500)
  }
})
