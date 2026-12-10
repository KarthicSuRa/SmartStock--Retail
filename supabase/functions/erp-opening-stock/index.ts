// Supabase Edge Function: erp-opening-stock
//
// Decision 0 (docs/DECISIONS.md): SmartStock sets each item's opening stock from
// SAP once; after that SAP never overwrites it automatically.
//
// For one store, reads SAP's unrestricted stock for the store's plant (summed
// over storage locations) and, for every material SmartStock does NOT track yet
// at that store, records an opening SAP_CHECKPOINT event through the same path
// the ingestion gateway uses (insert_inventory_event_with_projection: ledger
// row + projection_queue row in one transaction). The projection worker then
// applies it to inventory_position like any other event.
//
// "Already tracked" is decided in SQL (opening_stock_tracked_materials, 0920):
// any inventory event for the item, or a position row with a checkpoint, a last
// event or a non-zero figure. The same test runs again, in the same transaction
// as the insert (insert_opening_stock_event), so an item is never overwritten.
//
// Body: { store_id: <stores.id UUID>, dry_run?: boolean }

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { AdapterFactory } from "../_shared/erp-adapter/factory.ts"
import { requireAuth, authFailureResponse, resolveTenantScope, isAdmin } from "../_shared/security/require-auth.ts"
import { indexMaterials, planOpeningStock, type MaterialRef } from "./plan.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status })

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UNMAPPED_SAMPLE = 20

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  // Writes ledger events from SAP data: service role or an admin only.
  const auth = await requireAuth(req, { allowService: true })
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)
  if (!isAdmin(auth.ctx)) return json({ error: 'Forbidden: an admin role is required to load opening stock' }, 403)

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )
    const scope = resolveTenantScope(auth.ctx, req.headers.get('x-tenant-id'))
    if (!scope.ok) return authFailureResponse(scope, corsHeaders)
    const tenantId = scope.tenantId

    const payload = await req.json().catch(() => ({}))
    const storeId = payload?.store_id
    if (typeof storeId !== 'string' || !UUID_RE.test(storeId)) {
      return json({ error: 'store_id (a stores.id UUID) is required' }, 400)
    }
    const dryRun = payload?.dry_run === true

    const { data: store, error: storeErr } = await supabase
      .from('stores').select('id, name, sap_plant_code, is_active').eq('tenant_id', tenantId).eq('id', storeId).maybeSingle()
    if (storeErr) throw new Error(`stores read failed: ${storeErr.message}`)
    if (!store) return json({ error: 'store_id is not a store of this tenant' }, 404)
    if (!store.sap_plant_code) return json({ error: `Store ${store.name} has no SAP plant code; opening stock cannot be read.` }, 422)
    const plant = String(store.sap_plant_code)

    const adapter = await AdapterFactory.getAdapterForTenant(tenantId, supabase)
    const baselines = await adapter.fetchStockBaselines(plant)

    // material_master, all pages.
    const materials: MaterialRef[] = []
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase
        .from('material_master').select('id, sku, erp_material_number, base_uom')
        .eq('tenant_id', tenantId).order('id').range(from, from + 999)
      if (error) throw new Error(`material_master read failed: ${error.message}`)
      materials.push(...(data ?? []))
      if (!data || data.length < 1000) break
    }
    const lookup = indexMaterials(materials)

    // Which of the SAP-mapped materials does SmartStock already track here?
    const mappedIds = Array.from(new Set(baselines.map((b) => lookup(b.sku)?.id).filter((id): id is string => !!id)))
    const tracked = new Set<string>()
    for (let i = 0; i < mappedIds.length; i += 500) {
      const { data, error } = await supabase.rpc('opening_stock_tracked_materials', {
        p_tenant: tenantId, p_store: store.id, p_materials: mappedIds.slice(i, i + 500),
      })
      if (error) throw new Error(`opening_stock_tracked_materials failed: ${error.message}`)
      for (const id of (data ?? []) as string[]) tracked.add(id)
    }

    const plan = planOpeningStock(baselines, lookup, tracked)

    let created = plan.open.length
    let alreadyTracked = plan.already_tracked
    let failed = 0
    const failures: Array<{ material_id: string; error: string }> = []

    if (!dryRun) {
      created = 0
      const loadedAt = new Date().toISOString()
      for (const line of plan.open) {
        const { data: outcome, error } = await supabase.rpc('insert_opening_stock_event', {
          p_tenant: tenantId,
          p_store: store.id,
          p_material: line.material_id,
          p_qty: line.quantity,
          p_uom: line.uom,
          p_raw: { sap_plant: plant, sap_materials: line.sap_materials, sap_unrestricted_qty: line.quantity, loaded_at: loadedAt },
        })
        if (error) {
          console.error('[erp-opening-stock] insert failed:', store.id, line.material_id, error.message)
          failed++
          if (failures.length < UNMAPPED_SAMPLE) failures.push({ material_id: line.material_id, error: error.message })
        } else if (outcome === 'CREATED') created++
        else alreadyTracked++ // tracked, or its opening event exists already: untouched either way
      }
    }

    return json({
      status: failed === 0 ? 'completed' : 'completed_with_errors',
      dry_run: dryRun,
      store_id: store.id,
      plant,
      // dry run: how many opening events a real run would create
      created,
      already_tracked: alreadyTracked,
      unmapped_sap_materials: {
        count: plan.unmapped.length,
        sample: plan.unmapped.slice(0, UNMAPPED_SAMPLE),
      },
      zero_in_sap: plan.zero_in_sap,
      failed,
      failures,
    })
  } catch (error) {
    console.error('[erp-opening-stock] Execution error:', error)
    return json({ error: (error as Error).message }, 500)
  }
})
