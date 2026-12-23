// Supabase Edge Function: calculate-velocity
// Hourly/Daily Velocity Recalculation Function

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { VelocityCalculator } from "../_shared/reorder-engine/velocity-calculator.ts"
import { ContextMultipliers } from "../_shared/reorder-engine/context-multipliers.ts"
import { runPlanningBatch } from '../_shared/planning/batch.ts'
import { systemOrAdminOnly, requireAuth, authFailureResponse, resolveTenantScope } from "../_shared/security/require-auth.ts"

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
  const notAllowed = systemOrAdminOnly(auth.ctx, corsHeaders);
  if (notAllowed) return notAllowed;
  const scope = resolveTenantScope(auth.ctx, req.headers.get('x-tenant-id'))
  if (!scope.ok) return authFailureResponse(scope, corsHeaders)
  const tenantId = scope.tenantId

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    const requestData = await req.json().catch(() => ({}))
    const storeId = requestData.store_id

    const velocityCalc = new VelocityCalculator(supabase)
    const contextMult = new ContextMultipliers(supabase)

    // Per-item lookback and lead time, as the reorder engine uses them.
    const { data: configs, error: cfgErr } = await supabase
      .from('reorder_config')
      .select('store_id, material_id, velocity_lookback_days, velocity_smoothing_factor, lead_time_days')
      .eq('tenant_id', tenantId)
    if (cfgErr) throw cfgErr
    const configByKey = new Map((configs ?? []).map((c: any) => [`${c.store_id}|${c.material_id}`, c]))

    const calculate = async (item: { store_id: string; material_id: string }) => {
      const cfg: any = configByKey.get(`${item.store_id}|${item.material_id}`)
      const lookbackDays = Number(cfg?.velocity_lookback_days ?? 14)
      const leadTimeDays = Number(cfg?.lead_time_days ?? 7)
      const velocity = await velocityCalc.calculate({
        tenantId,
        storeId: item.store_id,
        materialId: item.material_id,
        lookbackDays,
        smoothingFactor: Number(cfg?.velocity_smoothing_factor ?? 0.30),
      })

      const context = await contextMult.calculate({
        tenantId,
        storeId: item.store_id,
        materialId: item.material_id,
        forecastDate: new Date(Date.now() + leadTimeDays * 86400000),
        baseVelocity: velocity.adjustedVelocityDaily,
      })

      const forecastVelocity = Math.max(0, velocity.adjustedVelocityDaily * context.compositeMultiplier)

      const { error: insErr } = await supabase.from('sales_velocity').insert({
        tenant_id: tenantId,
        store_id: item.store_id,
        material_id: item.material_id,
        // The exact window the calculator used (complete days up to yesterday).
        period_start: velocity.periodStart,
        period_end: velocity.periodEnd,
        period_days: lookbackDays,
        base_velocity_daily: velocity.baseVelocityDaily,
        adjusted_velocity_daily: velocity.adjustedVelocityDaily,
        weather_multiplier: context.weatherMultiplier,
        holiday_multiplier: context.holidayMultiplier,
        promotion_multiplier: context.promotionMultiplier,
        forecast_velocity_daily: forecastVelocity,
        data_points: velocity.dataPoints,
        stockout_days: velocity.stockoutDays,
        coefficient_of_variation: velocity.coefficientOfVariation,
        velocity_vs_prev_period_pct: velocity.trendPct,
      })
      if (insErr) throw insErr
    }

    if (requestData.mode === 'batch') {
      if (auth.ctx.kind !== 'service') {
        return new Response(JSON.stringify({ error: 'Batch runs are for the scheduler only' }), {
          status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      const summary = await runPlanningBatch(supabase, { tenantId, job: 'velocity', limit: requestData.limit }, calculate)
      return new Response(JSON.stringify(summary), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
    }

    // Every store × material with a live stock position.
    const items: Array<{ store_id: string; material_id: string }> = []
    const PAGE = 1000
    for (let from = 0; ; from += PAGE) {
      let query = supabase
        .from('v_inventory_planning')
        .select('store_id, material_id')
        .eq('tenant_id', tenantId)
        .order('store_id')
        .order('material_id')
        .range(from, from + PAGE - 1)
      if (storeId) query = query.eq('store_id', storeId)
      const { data, error } = await query
      if (error) throw error
      items.push(...(data ?? []))
      if (!data || data.length < PAGE) break
    }

    let processed = 0
    const failures: Array<{ store_id: string; material_id: string; error: string }> = []
    for (const item of items) {
      try {
        await calculate(item)
        processed++
      } catch (err) {
        failures.push({ store_id: item.store_id, material_id: item.material_id, error: (err as Error).message })
      }
    }

    return new Response(JSON.stringify({
      status: 'completed',
      tenant_id: tenantId,
      items_calculated: processed,
      failed: failures.length,
      failures: failures.slice(0, 20),
      timestamp: new Date().toISOString()
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 })

  } catch (error) {
    console.error('[calculate-velocity] Execution error:', error)
    return new Response(JSON.stringify({ error: (error as Error).message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 500
    })
  }
})
