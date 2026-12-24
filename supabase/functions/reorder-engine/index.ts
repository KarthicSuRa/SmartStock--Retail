// Supabase Edge Function: reorder-engine
// Predictive evaluation and (opt-in) procurement staging.
//
// Safety rules enforced here:
//   * Demand factors with missing/stale data are NOT applied; they are visible
//     in data_quality and block auto-staging.
//   * Safety stock uses real demand CV and lead-time variability; no NaN, no
//     invented vendor, no double-counted safety stock.
//   * Auto-staging is opt-in per SKU/store, gated by confidence and value, and
//     never auto-releases a PO. STO recommendations always need a human because
//     the SAP adapter refuses UB documents.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { VelocityCalculator } from "../_shared/reorder-engine/velocity-calculator.ts"
import { ContextMultipliers, ContextualResult } from "../_shared/reorder-engine/context-multipliers.ts"
import { SafetyStockFormula } from "../_shared/reorder-engine/safety-stock-formula.ts"
import { STOOptimizer } from "../_shared/reorder-engine/sto-optimizer.ts"
import { ProcurementGenerator } from "../_shared/reorder-engine/procurement-generator.ts"
import { wholeUnits } from "../_shared/reorder-engine/order-quantity.ts"
import {
  evaluateForecastTrust,
  PersistedForecastRow,
  selectForecastVersion,
} from "../_shared/reorder-engine/forecast-trust.ts"
import { computeOnOrder, ON_ORDER_STATUSES, requisitionClock } from "../_shared/reorder-engine/on-order.ts"
import { runPlanningBatch } from "../_shared/planning/batch.ts"
import { systemOrAdminOnly, requireAuth, authFailureResponse, resolveTenantScope } from "../_shared/security/require-auth.ts"
import { loadStoreTimeZone, localDate } from "../_shared/demand/sales-history.ts"
import { loadControls } from "../_shared/automation.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

const MODEL_VERSION = 'reorder-v2-gated'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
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
    const { store_id, material_id } = payload

    const velocityCalc = new VelocityCalculator(supabase)
    const contextMult = new ContextMultipliers(supabase)
    const safetyStock = new SafetyStockFormula()
    const stoOptimizer = new STOOptimizer(supabase)
    const procurement = new ProcurementGenerator(supabase)
    // Administrator pauses (0860): alerts are still raised, but nothing is
    // staged or released automatically while paused.
    const controls = await loadControls(supabase, tenantId)

    const results: any[] = []
    let stagedCount = 0
    let blockedCount = 0

    const evaluate = async (material: any) => {
      const matId = material.material_id
      const stoId = material.store_id
      if (!stoId || !matId) {
        results.push({ material_id: matId, error: 'store_id or material_id missing' })
        return
      }

      try {
        const { data: config } = await supabase
          .from('reorder_config')
          .select('*')
          .eq('tenant_id', tenantId)
          .eq('store_id', stoId)
          .eq('material_id', matId)
          .maybeSingle()

        const lookbackDays = config?.velocity_lookback_days ?? 14
        const leadTimeDays = Number(config?.lead_time_days ?? 7)
        const leadTimeVariabilityPct = Number(config?.lead_time_variability_pct ?? 20)
        const serviceLevelPct = Number(config?.service_level_pct ?? 95)
        const reviewPeriodDays = Number(config?.review_period_days ?? 7)

        const velocity = await velocityCalc.calculate({
          tenantId,
          storeId: stoId,
          materialId: matId,
          lookbackDays,
          smoothingFactor: config?.velocity_smoothing_factor ?? 0.30,
        })

        const context: ContextualResult = await contextMult.calculate({
          tenantId,
          storeId: stoId,
          materialId: matId,
          forecastDate: new Date(Date.now() + leadTimeDays * 86400000),
          baseVelocity: velocity.adjustedVelocityDaily,
          disabledFactors: {
            weather: config?.disable_weather_factor === true,
            holiday: config?.disable_holiday_factor === true,
            promotion: config?.disable_promo_factor === true,
          },
        })

        // A persisted P50/P90 forecast replaces the statistical formula ONLY
        // when a persisted accuracy record shows measured error inside the
        // agreed thresholds. `forecast-trust.ts` keeps that rule testable.
        const todayIso = localDate(new Date(), await loadStoreTimeZone(supabase, tenantId, stoId))
        const horizonEnd = new Date(Date.now() + (leadTimeDays + 30) * 86400000).toISOString().split('T')[0]
        const { data: forecastRows } = await supabase
          .from('demand_forecasts')
          .select('horizon_days, model_version, p50_qty, p90_qty, generated_at, forecast_date')
          .eq('tenant_id', tenantId)
          .eq('store_id', stoId)
          .eq('material_id', matId)
          .gte('forecast_date', todayIso)
          .lte('forecast_date', horizonEnd)
          .order('forecast_date', { ascending: true })
          .limit(120)

        let quantilePlan: (ReturnType<SafetyStockFormula['calculateFromQuantiles']> & { modelVersion: string }) | null = null
        let forecastDrifted = false

        if (forecastRows?.length) {
          const selected = selectForecastVersion(forecastRows as PersistedForecastRow[])
          const { data: accuracy } = await supabase
            .from('forecast_accuracy')
            .select('status, backtest_wape, backtest_p90_coverage, wape, p90_coverage')
            .eq('tenant_id', tenantId)
            .eq('store_id', stoId)
            .eq('material_id', matId)
            .eq('model_version', selected?.version ?? '')
            // Rows written by the forecaster; the evaluator's are read below.
            .not('backtest_pinball_loss', 'is', null)
            .order('evaluation_date', { ascending: false })
            .limit(1)
            .maybeSingle()

          const { data: live } = await supabase
            .from('forecast_accuracy')
            .select('live_status')
            .eq('tenant_id', tenantId)
            .eq('store_id', stoId)
            .eq('material_id', matId)
            .eq('model_version', selected?.version ?? '')
            .not('live_status', 'is', null)
            .order('evaluation_date', { ascending: false })
            .limit(1)
            .maybeSingle()

          const trust = evaluateForecastTrust({
            rows: forecastRows as PersistedForecastRow[],
            accuracy: accuracy && { ...accuracy, live_status: live?.live_status },
            leadTimeDays,
            today: todayIso,
          })
          forecastDrifted = trust.drifted

          if (trust.trusted && trust.modelVersion) {
            quantilePlan = {
              ...safetyStock.calculateFromQuantiles({
                days: trust.windowRows.map((r) => ({ p50: Number(r.p50_qty ?? 0), p90: Number(r.p90_qty ?? 0) })),
                leadTimeDays,
                leadTimeVariabilityPct,
                serviceLevelPct,
                reviewPeriodDays,
              }),
              modelVersion: trust.modelVersion,
            }
          }
        }

        const statistical = safetyStock.calculate({
          forecastVelocityDaily: Math.max(0, velocity.adjustedVelocityDaily * context.compositeMultiplier),
          leadTimeDays,
          demandCoefficientOfVariation: velocity.coefficientOfVariation,
          leadTimeVariabilityPct,
          serviceLevelPct,
          reviewPeriodDays,
        })

        const forecastVelocity = quantilePlan?.dailyDemand ??
          Math.max(0, velocity.adjustedVelocityDaily * context.compositeMultiplier)
        const safety = quantilePlan ?? statistical
        const targetLevel = safety.coverageDemand + safety.safetyStock

        const currentStock = Number(material.available_qty ?? 0)

        // Avoid double-ordering what is already on order: recommended, approved,
        // raised in SAP by hand, or created in SAP, until it is received or
        // lead time + review period have passed (on-order.ts).
        const { data: openPRs, error: inboundError } = await supabase
          .from('staged_prs')
          .select('qty_rounded, status, created_at, approved_at, submitted_at, raised_at')
          .eq('tenant_id', tenantId)
          .eq('store_id', stoId)
          .eq('material_id', matId)
          .in('status', [...ON_ORDER_STATUSES])
        if (inboundError) throw new Error(`Open requisitions could not be read: ${inboundError.message}`)
        const starts = (openPRs ?? []).map((r: any) => requisitionClock(r)).filter((t: number | null): t is number => t != null)
        let receipts: { at: number; qty: number | null }[] = []
        if (starts.length) {
          const { data: receiptRows, error: receiptError } = await supabase
            .from('goods_receipts')
            .select('posted_at, quantity_received')
            .eq('tenant_id', tenantId)
            .eq('store_id', stoId)
            .eq('material_id', matId)
            .gte('posted_at', new Date(Math.min(...starts)).toISOString())
          if (receiptError) throw new Error(`Goods receipts could not be read: ${receiptError.message}`)
          receipts = (receiptRows ?? [])
            .map((r: any) => ({ at: Date.parse(r.posted_at), qty: r.quantity_received == null ? null : Number(r.quantity_received) }))
            .filter((r) => Number.isFinite(r.at))
        }
        const onOrder = computeOnOrder(openPRs ?? [], receipts, Date.now(), leadTimeDays, reviewPeriodDays)
        const inboundQty = onOrder.qty

        const runoutDays = forecastVelocity > 0 ? currentStock / forecastVelocity : 999
        let alertType: string | null = null
        let severity = 'medium'
        if (currentStock <= safety.safetyStock) {
          alertType = 'CRITICAL_RISK'
          severity = 'critical'
        } else if (currentStock <= safety.reorderPoint) {
          alertType = 'REPLENISHMENT_NEEDED'
          severity = 'high'
        } else if (runoutDays <= leadTimeDays) {
          alertType = 'STOCKOUT_IMMIMENT'
          severity = 'medium'
        }

        // One live alert per store × material: a later run updates it instead
        // of adding another row.
        const { data: existingAlert } = await supabase
          .from('reorder_alerts')
          .select('id, status')
          .eq('tenant_id', tenantId)
          .eq('store_id', stoId)
          .eq('material_id', matId)
          .in('status', ['open', 'acknowledged', 'staged'])
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()

        if (!alertType) {
          // Stock recovered: close an alert nobody has acted on yet.
          if (existingAlert?.status === 'open') {
            await supabase.from('reorder_alerts').update({ status: 'dismissed' }).eq('id', existingAlert.id)
          }
          results.push({
            material_id: matId,
            sku: material.sku,
            status: 'HEALTHY',
            runout_days: Number(runoutDays.toFixed(2)),
            velocity: Number(forecastVelocity.toFixed(2)),
          })
          return
        }

        // Order-up-to minus stock on hand and stock already on order.
        const netRequirement = Math.max(0, targetLevel - currentStock - inboundQty)
        const uom = material.uom ?? 'EA'

        const stoCheck = await stoOptimizer.check({
          tenantId,
          requestingStoreId: stoId,
          materialId: matId,
          neededQty: wholeUnits(netRequirement, uom),
          uom,
        })
        // What is suggested must be orderable: whole pieces for a transfer,
        // the supplier's pack and minimum for a purchase.
        const recommendedQty = stoCheck.canFulfillViaSTO
          ? wholeUnits(netRequirement, uom)
          : await procurement.orderableQty(tenantId, matId, netRequirement, uom, config?.preferred_vendor_id ?? undefined)

        // Confidence is read from the inventory integrity engine. Missing or
        // low-confidence stock must not drive an automatic commitment.
        const confidenceScore = material.confidence_score != null ? Number(material.confidence_score) : null
        const minConfidence = Number(config?.min_confidence_score ?? 70)

        const unreliableSignals = Object.values(context.dataQuality)
          .filter((s) => s === 'UNAVAILABLE' || s === 'STALE')
        let blockedReason: string | null = null

        if (recommendedQty <= 0) blockedReason = 'No net requirement after on-hand and open requisitions'
        else if (stoCheck.canFulfillViaSTO) blockedReason = 'STO recommendation requires human approval (SAP adapter refuses UB documents)'
        else if (confidenceScore === null) blockedReason = 'No inventory confidence score; cannot auto-stage'
        else if (confidenceScore < minConfidence) blockedReason = `Inventory confidence ${confidenceScore} below ${minConfidence}`
        else if (unreliableSignals.length) blockedReason = `Unreliable context signals: ${unreliableSignals.join(', ')}`
        else if (forecastDrifted) blockedReason = 'Forecast accuracy is in DRIFT; statistical fallback used and auto-staging blocked'
        else if (config?.auto_reorder === true && controls.auto_reorder.paused) {
          blockedReason = `Automatic ordering is paused by an administrator${controls.auto_reorder.reason ? `: ${controls.auto_reorder.reason}` : ''}`
        }
        else if (config?.auto_reorder_max_qty !== null && config?.auto_reorder_max_qty !== undefined &&
                 recommendedQty > Number(config.auto_reorder_max_qty)) {
          blockedReason = `Recommended quantity exceeds auto_reorder_max_qty (${config.auto_reorder_max_qty})`
        }

        // A staged alert already has a requisition; do not stage another.
        if (existingAlert?.status === 'staged' && !blockedReason) {
          blockedReason = 'A requisition is already staged for this alert'
        }

        const explanation = {
          model_version: MODEL_VERSION,
          base_velocity_daily: velocity.baseVelocityDaily,
          adjusted_velocity_daily: velocity.adjustedVelocityDaily,
          demand_cv: velocity.coefficientOfVariation,
          stockout_days: velocity.stockoutDays,
          trend_pct: velocity.trendPct,
          context_multipliers: {
            weather: context.weatherMultiplier,
            holiday: context.holidayMultiplier,
            promotion: context.promotionMultiplier,
            local_event: context.localEventMultiplier,
            composite: context.compositeMultiplier,
          },
          data_quality: context.dataQuality,
          reasoning: context.reasoning,
          safety_stock_formula: safety.safetyStockFormula,
          forecast_source: quantilePlan?.modelVersion ?? 'statistical_fallback',
          forecast_p50_lead_time: quantilePlan?.p50 ?? null,
          forecast_p90_lead_time: quantilePlan?.p90 ?? null,
          forecast_drifted: forecastDrifted,
          lead_time_days: leadTimeDays,
          review_period_days: reviewPeriodDays,
          service_level_pct: serviceLevelPct,
          coverage_demand: safety.coverageDemand,
          target_level: targetLevel,
          current_stock: currentStock,
          net_requirement: netRequirement,
          inbound_qty: inboundQty,
          on_order_received_excluded: onOrder.received,
          on_order_expired_excluded: onOrder.expired,
          runout_days: Number(runoutDays.toFixed(2)),
        }

        const alertFields = {
          tenant_id: tenantId,
          store_id: stoId,
          material_id: matId,
          alert_type: alertType,
          severity,
          current_stock: currentStock,
          uom: material.uom ?? 'EA',
          safety_stock: safety.safetyStock,
          reorder_point: safety.reorderPoint,
          runout_days: Number(runoutDays.toFixed(2)),
          recommended_qty: recommendedQty,
          recommended_method: stoCheck.canFulfillViaSTO ? 'STO' : (severity === 'critical' ? 'EMERGENCY_PO' : 'PR'),
          recommended_source_store_id: stoCheck.sourceStoreId ?? null,
          inbound_qty: inboundQty,
          forecast_explanation: explanation,
          model_version: MODEL_VERSION,
          confidence_score: confidenceScore,
          data_quality: context.dataQuality,
          blocked_reason: blockedReason,
        }
        let alert: { id: string } | null = null
        if (existingAlert) {
          const { data } = await supabase
            .from('reorder_alerts')
            .update({ ...alertFields, generated_at: new Date().toISOString() })
            .eq('id', existingAlert.id)
            .select('id')
            .single()
          alert = data
        } else {
          const { data } = await supabase
            .from('reorder_alerts')
            .insert({ ...alertFields, status: 'open' })
            .select('id')
            .single()
          alert = data
        }


        let staged = false
        const autoReorder = config?.auto_reorder === true
        if (autoReorder && !blockedReason) {
          try {
            const { stagedPrId } = await procurement.generate({
              tenantId,
              storeId: stoId,
              materialId: matId,
              sku: material.sku,
              currentStock,
              recommendedQty: netRequirement,
              uom,
              fulfillmentMethod: 'EXTERNAL_PR',
              vendorId: config?.preferred_vendor_id ?? undefined,
              alertId: alert?.id,
              // Critical alerts are NOT auto-released unless explicitly enabled.
              executionMode:
                severity === 'critical' && config?.auto_release_critical === true && !controls.auto_release_critical.paused ? 'IMMEDIATE' : 'BATCH',
              urgencyReason: `${alertType}: runout in ${runoutDays.toFixed(1)} days`,
            })
            if (alert?.id) {
              await supabase.from('reorder_alerts').update({
                status: 'staged',
                staged_pr_id: stagedPrId,
                recommended_vendor_id: config?.preferred_vendor_id ?? null,
              }).eq('id', alert.id)
            }
            staged = true
            stagedCount++
          } catch (err) {
            blockedReason = (err as Error).message
            if (alert?.id) {
              await supabase.from('reorder_alerts').update({ blocked_reason: blockedReason }).eq('id', alert.id)
            }
          }
        }

        if (blockedReason) blockedCount++
        results.push({
          material_id: matId,
          sku: material.sku,
          alert: alertType,
          severity,
          current_stock: currentStock,
          runout_days: Number(runoutDays.toFixed(2)),
          recommended_qty: recommendedQty,
          fulfillment: stoCheck.canFulfillViaSTO ? 'STO' : 'EXTERNAL',
          confidence_score: confidenceScore,
          data_quality: context.dataQuality,
          staged,
          blocked_reason: blockedReason,
        })
      } catch (err) {
        // One bad SKU must not abort the whole planning run; make it visible.
        results.push({
          material_id: matId,
          sku: material.sku,
          error: (err as Error).message,
        })
      }
    }

    const PLANNING_COLUMNS = 'store_id, material_id, sku, description, uom, available_qty, confidence_score'
    if (payload.mode === 'batch') {
      if (auth.ctx.kind !== 'service') return json({ error: 'Batch runs are for the scheduler only' }, 403)
      return json(await runPlanningBatch(supabase, { tenantId, job: 'reorder', limit: payload.limit }, async (item) => {
        const { data, error } = await supabase.from('v_inventory_planning').select(PLANNING_COLUMNS)
          .eq('tenant_id', tenantId).eq('store_id', item.store_id).eq('material_id', item.material_id).limit(1)
        if (error) throw error
        if (!data?.length) return
        await evaluate(data[0])
        const outcome = results[results.length - 1]
        if (outcome?.error) throw new Error(outcome.error)
      }))
    }

    // One row per store × material from the event-sourced stock position.
    let planningQuery = supabase
      .from('v_inventory_planning')
      .select(PLANNING_COLUMNS)
      .eq('tenant_id', tenantId)
    if (store_id) planningQuery = planningQuery.eq('store_id', store_id)
    if (material_id) planningQuery = planningQuery.eq('material_id', material_id)
    const materials: any[] = []
    const PAGE = 1000
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await planningQuery.order('store_id').order('material_id').range(from, from + PAGE - 1)
      if (error) throw error
      materials.push(...(data ?? []))
      if (!data || data.length < PAGE) break
    }

    for (const material of materials) await evaluate(material)

    return json({
      status: 'completed',
      tenant_id: tenantId,
      evaluated: materials.length,
      alerts_generated: results.filter((r) => r.alert).length,
      staged: stagedCount,
      blocked: blockedCount,
      model_version: MODEL_VERSION,
      results,
    })
  } catch (error) {
    console.error('[reorder-engine] Execution error:', error)
    return json({ status: 'failed', error: (error as Error).message }, 500)
  }
})
