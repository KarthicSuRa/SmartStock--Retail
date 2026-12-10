// Supabase Edge Function: erp-batch-stock-sync
//
// Decision 4 (docs/DECISIONS.md): stock that has no batch record. Reads SAP's
// batch stock per plant (A_MatlStkInAcctMod with Batch) and each batch's expiry
// (API_BATCH_SRV A_Batch), then:
//   1. creates the inventory_batches rows SmartStock does not have yet
//      (never changes an existing row's quantity);
//   2. marks active batches SAP no longer holds as 'sold', but only batches
//      created at least a day ago, so a receipt still in flight is not closed.
// Products that are not batch-managed in SAP have no batch rows and no expiry;
// none is invented.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { AdapterFactory } from "../_shared/erp-adapter/factory.ts"
import type { BatchStockProvider } from "../_shared/erp-adapter/types.ts"
import { normalizeMaterialNumber } from "../_shared/reconciliation/classify.ts"
import { requireAuth, authFailureResponse, resolveTenantScope, isAdmin } from "../_shared/security/require-auth.ts"
import { planBatchSync } from "./plan.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status })

function isBatchStockProvider(adapter: unknown): adapter is BatchStockProvider {
  const a = adapter as Partial<BatchStockProvider>
  return typeof a?.fetchBatchStock === 'function' && typeof a?.fetchBatchExpiry === 'function'
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  // Writes batch records from SAP data: service role or an admin only.
  const auth = await requireAuth(req, { allowService: true })
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)
  if (!isAdmin(auth.ctx)) return json({ error: 'Forbidden: an admin role is required to run the batch stock sync' }, 403)

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )
    const scope = resolveTenantScope(auth.ctx, req.headers.get('x-tenant-id'))
    if (!scope.ok) return authFailureResponse(scope, corsHeaders)
    const tenantId = scope.tenantId

    const payload = await req.json().catch(() => ({}))
    const onlyStore: string | undefined = typeof payload.store_id === 'string' ? payload.store_id : undefined

    const adapter = await AdapterFactory.getAdapterForTenant(tenantId, supabase)
    if (!isBatchStockProvider(adapter)) {
      return json({ error: 'The configured ERP adapter cannot read batch stock; the batch stock sync needs the SAP adapter.' }, 422)
    }

    let storeQuery = supabase
      .from('stores').select('id, sap_plant_code').eq('tenant_id', tenantId).eq('is_active', true).not('sap_plant_code', 'is', null)
    if (onlyStore) storeQuery = storeQuery.eq('id', onlyStore)
    const { data: storeRows, error: storeErr } = await storeQuery
    if (storeErr) throw new Error(`stores read failed: ${storeErr.message}`)

    // SAP material number -> material_master.id (normalised: SAP pads with zeros).
    const materialByKey = new Map<string, string | null>()
    const resolveMaterials = async (skus: string[]) => {
      const unknown = Array.from(new Set(skus.filter((s) => !materialByKey.has(normalizeMaterialNumber(s)))))
      for (let i = 0; i < unknown.length; i += 100) {
        const chunk = unknown.slice(i, i + 100)
        const variants = Array.from(new Set(chunk.flatMap((s) => [s, normalizeMaterialNumber(s)])))
        const { data, error } = await supabase
          .from('material_master').select('id, erp_material_number, sku')
          .eq('tenant_id', tenantId).in('erp_material_number', variants)
        if (error) throw new Error(`material_master read failed: ${error.message}`)
        for (const m of data ?? []) materialByKey.set(normalizeMaterialNumber(m.erp_material_number), m.id)
        const missing = chunk.map(normalizeMaterialNumber).filter((k) => !materialByKey.has(k))
        if (missing.length > 0) {
          const { data: bySku, error: skuErr } = await supabase
            .from('material_master').select('id, sku').eq('tenant_id', tenantId).in('sku', missing)
          if (skuErr) throw new Error(`material_master read failed: ${skuErr.message}`)
          for (const m of bySku ?? []) materialByKey.set(normalizeMaterialNumber(m.sku), m.id)
        }
        for (const s of chunk) if (!materialByKey.has(normalizeMaterialNumber(s))) materialByKey.set(normalizeMaterialNumber(s), null)
      }
    }
    const materialIdOf = (sku: string) => materialByKey.get(normalizeMaterialNumber(sku)) ?? null

    const totals = {
      stores: 0,
      sap_batches: 0,
      created: 0,
      already_known: 0,
      skipped_no_expiry: 0,
      skipped_unknown_material: 0,
      closed: 0,
      close_skipped_empty_sap: 0,
      failed: 0,
    }
    const storeErrors: Array<{ store_id: string; plant: string; error: string }> = []

    for (const store of storeRows ?? []) {
      const plant = String(store.sap_plant_code)
      try {
        const stock = await adapter.fetchBatchStock(plant)
        const skus = Array.from(new Set(stock.map((r) => r.sku)))
        const expiries = await adapter.fetchBatchExpiry(skus, plant)
        const plan = planBatchSync(stock, expiries)
        await resolveMaterials(skus)

        totals.stores++
        totals.sap_batches += plan.held.length
        totals.skipped_no_expiry += plan.no_expiry

        for (const c of plan.candidates) {
          const materialId = materialIdOf(c.sku)
          if (!materialId) {
            totals.skipped_unknown_material++
            continue
          }
          const { data: outcome, error } = await supabase.rpc('sync_batch_from_sap', {
            p_tenant: tenantId,
            p_store: store.id,
            p_material: materialId,
            p_batch: c.batch_number,
            p_manufacturing: c.manufacture_date,
            p_expiry: c.expiry_date,
            p_qty: c.quantity,
            p_uom: c.uom ?? null,
          })
          if (error) {
            console.error('[erp-batch-stock-sync] sync_batch_from_sap failed:', store.id, c.sku, c.batch_number, error.message)
            totals.failed++
          } else if (outcome === 'CREATED') totals.created++
          else totals.already_known++
        }

        // Close what SAP no longer holds. Never against an empty answer.
        const heldMaterials: string[] = []
        const heldBatches: string[] = []
        for (const h of plan.held) {
          const materialId = materialIdOf(h.sku)
          if (materialId) {
            heldMaterials.push(materialId)
            heldBatches.push(h.batch_number)
          }
        }
        if (heldMaterials.length === 0) {
          totals.close_skipped_empty_sap++
        } else {
          const { data: closed, error } = await supabase.rpc('close_batches_not_in_sap', {
            p_tenant: tenantId,
            p_store: store.id,
            p_materials: heldMaterials,
            p_batches: heldBatches,
          })
          if (error) {
            console.error('[erp-batch-stock-sync] close_batches_not_in_sap failed:', store.id, error.message)
            totals.failed++
          } else totals.closed += Number(closed ?? 0)
        }
      } catch (err) {
        console.error('[erp-batch-stock-sync] store failed:', store.id, plant, err)
        storeErrors.push({ store_id: store.id, plant, error: (err as Error).message })
      }
    }

    return json({
      status: storeErrors.length === 0 && totals.failed === 0 ? 'completed' : 'completed_with_errors',
      tenant_id: tenantId,
      ...totals,
      store_errors: storeErrors,
    })
  } catch (error) {
    console.error('[erp-batch-stock-sync] Execution error:', error)
    return json({ error: (error as Error).message }, 500)
  }
})
