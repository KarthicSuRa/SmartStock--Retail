// Supabase Edge Function: erp-goods-receipt
// Inbound Goods Receipt Sync and PO Reconciliation Endpoint

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { AdapterFactory } from "../_shared/erp-adapter/factory.ts"
import { GoodsReceiptMatcher } from "../_shared/execution/gr-matcher.ts"
import { parseSapDate } from "../_shared/batches/sap-date.ts"
import { normalizeMaterialNumber } from "../_shared/reconciliation/classify.ts"
import { systemOrAdminOnly, requireAuth, authFailureResponse, resolveTenantScope } from "../_shared/security/require-auth.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  // Inbound GR matching mutates PO/receipt state: never anonymous.
  const auth = await requireAuth(req, { allowService: true })
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)
  const notAllowed = systemOrAdminOnly(auth.ctx, corsHeaders);
  if (notAllowed) return notAllowed;

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    const scope = resolveTenantScope(auth.ctx, req.headers.get('x-tenant-id'))
    if (!scope.ok) return authFailureResponse(scope, corsHeaders)
    const tenantId = scope.tenantId

    const payload = await req.json().catch(() => ({}))
    const since = payload.since

    const adapter = await AdapterFactory.getAdapterForTenant(tenantId, supabase)
    const grs = await adapter.fetchGoodsReceipts(since)
    // goods_receipts.erp_config_id is a uuid: record the real configuration.
    const erpConfigId = AdapterFactory.configIdOf(adapter)

    const matcher = new GoodsReceiptMatcher(supabase)
    const results = []

    // Lookups for batch recording: SAP plant -> store, SAP material -> material.
    const { data: storeRows, error: storeErr } = await supabase
      .from('stores').select('id, sap_plant_code').eq('tenant_id', tenantId)
    if (storeErr) throw new Error(`stores read failed: ${storeErr.message}`)
    const storeByPlant = new Map<string, string>((storeRows ?? []).map((s: any) => [String(s.sap_plant_code), s.id]))
    const materialByNumber = new Map<string, string>()
    const batchStats = {
      recorded: 0,
      already_recorded: 0,
      skipped_no_batch: 0,
      skipped_no_expiry: 0,
      reversed: 0,
      reversal_already_recorded: 0,
      reversal_no_batch: 0,
      skipped_unknown_store: 0,
      skipped_unknown_material: 0,
      failed: 0,
    }
    const resolveMaterial = async (sku: string): Promise<string | null> => {
      const key = normalizeMaterialNumber(sku)
      if (!materialByNumber.has(key)) {
        let { data } = await supabase
          .from('material_master')
          .select('id')
          .eq('tenant_id', tenantId)
          .in('erp_material_number', Array.from(new Set([sku, key])))
          .limit(1)
          .maybeSingle()
        if (!data) {
          ;({ data } = await supabase
            .from('material_master').select('id').eq('tenant_id', tenantId).eq('sku', key).limit(1).maybeSingle())
        }
        materialByNumber.set(key, data?.id ?? '')
      }
      return materialByNumber.get(key) || null
    }

    for (const gr of grs) {
      const enrichedGR = {
        ...gr,
        tenant_id: tenantId,
        erp_config_id: erpConfigId
      }

      const matchResult = await matcher.matchIncomingGR(enrichedGR)
      // Batch + expiry -> inventory_batches. Items that are not batch-managed are counted, not recorded.
      const batch = String(gr.batch_number ?? '').trim()
      const expiry = parseSapDate(gr.shelf_life_expiration_date)
      const isReversal = gr.movement_type === '102'
      // A reversal needs the batch only; a receipt also needs its expiry.
      if (!batch) batchStats.skipped_no_batch++
      else if (!isReversal && !expiry) batchStats.skipped_no_expiry++
      else {
        const storeId = storeByPlant.get(String(gr.erp_plant ?? gr.store_id ?? ''))
        const materialId = await resolveMaterial(gr.sku)
        if (!storeId) batchStats.skipped_unknown_store++
        else if (!materialId) batchStats.skipped_unknown_material++
        else if (isReversal) {
          // Reduces the batch it reverses, once per goods-receipt line.
          const { data: outcome, error: batchErr } = await supabase.rpc('record_batch_reversal', {
            p_tenant: tenantId,
            p_store: storeId,
            p_material: materialId,
            p_batch: batch,
            p_qty: gr.quantity_received,
            p_gr_id: gr.gr_id,
          })
          if (batchErr) {
            console.error('[erp-goods-receipt] record_batch_reversal failed:', gr.gr_id, batchErr.message)
            batchStats.failed++
          } else if (outcome === 'DUPLICATE') batchStats.reversal_already_recorded++
          else if (outcome === 'NO_BATCH') batchStats.reversal_no_batch++
          else batchStats.reversed++
        } else {
          const { data: outcome, error: batchErr } = await supabase.rpc('record_batch_receipt', {
            p_tenant: tenantId,
            p_store: storeId,
            p_material: materialId,
            p_batch: batch,
            p_manufacturing: parseSapDate(gr.manufacture_date),
            p_expiry: expiry,
            p_qty: gr.quantity_received,
            p_uom: gr.uom ?? null,
            p_gr_id: gr.gr_id,
          })
          if (batchErr) {
            console.error('[erp-goods-receipt] record_batch_receipt failed:', gr.gr_id, batchErr.message)
            batchStats.failed++
          } else if (outcome === 'DUPLICATE') batchStats.already_recorded++
          else batchStats.recorded++
        }
      }

      results.push({
        gr_number: gr.erp_gr_number,
        sku: gr.sku,
        matched: matchResult.matched,
        variance: matchResult.variance
      })
    }

    return new Response(JSON.stringify({
      status: 'completed',
      tenant_id: tenantId,
      fetched: grs.length,
      matched: results.filter(r => r.matched).length,
      batches: batchStats,
      results
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 })

  } catch (error) {
    console.error('[erp-goods-receipt] Execution error:', error)
    return new Response(JSON.stringify({ error: (error as Error).message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 500
    })
  }
})
