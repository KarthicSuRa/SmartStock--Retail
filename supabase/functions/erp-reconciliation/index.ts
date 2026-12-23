// Supabase Edge Function: erp-reconciliation
// Store-wide SAP stock comparison.
//
// Reads SAP unrestricted-use stock for one store's plant, maps each SAP
// material to the local material master, compares it with SmartStock's
// estimated on-hand, and persists the result:
//   - inventory_reconciliations (one row per material),
//   - SAP_VARIANCE operational cases for unexplained differences,
//   - inventory_position.reconciliation_status.
// The Reconciliation console and the Actions inbox read these tables.
//
// Body: { store_id: <stores.id UUID | SAP plant code>, sku?: string, persist?: boolean }
// persist:false returns a preview and writes nothing.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { AdapterFactory } from "../_shared/erp-adapter/factory.ts"
import { canAccessStore, STORE_REFUSAL, requireAuth, authFailureResponse, resolveTenantScope, isAdmin } from "../_shared/security/require-auth.ts"
import { classifyVariance, normalizeMaterialNumber } from "../_shared/reconciliation/classify.ts"
import { persistReconciliations, type ReconciliationLine } from "../_shared/reconciliation/persist.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

const RECONCILE_ROLES = new Set(['store_manager', 'district_manager', 'regional_manager'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PAGE = 1000

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status })

// deno-lint-ignore no-explicit-any
async function readAll(build: (from: number, to: number) => any): Promise<any[]> {
  const rows: any[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1)
    if (error) throw new Error(error.message)
    rows.push(...(data ?? []))
    if (!data || data.length < PAGE) return rows
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  // Reconciliation reads SAP and writes cases: never anonymous.
  const auth = await requireAuth(req, { allowService: true })
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)

  const scope = resolveTenantScope(auth.ctx, req.headers.get('x-tenant-id'))
  if (!scope.ok) return authFailureResponse(scope, corsHeaders)
  const tenantId = scope.tenantId

  if (auth.ctx.kind !== 'service' && !isAdmin(auth.ctx) && !(auth.ctx.role && RECONCILE_ROLES.has(auth.ctx.role))) {
    return json({ error: 'Forbidden: a manager or admin role is required to run reconciliation' }, 403)
  }
  if (!UUID_RE.test(tenantId ?? '')) {
    return json({ error: 'A tenant (UUID) is required; service callers pass it in x-tenant-id' }, 422)
  }

  try {
    const body = await req.json().catch(() => ({}))
    const { store_id, sku } = body
    const persist = body.persist !== false

    if (!store_id) {
      return json({ error: 'store_id (stores.id or SAP plant code) is required' }, 400)
    }

    const db = supabase()

    // Resolve the store within this tenant only.
    let storeQuery = db.from('stores').select('id, name, sap_plant_code').eq('tenant_id', tenantId)
    storeQuery = UUID_RE.test(String(store_id))
      ? storeQuery.eq('id', store_id)
      : storeQuery.eq('sap_plant_code', String(store_id))
    const { data: store, error: storeErr } = await storeQuery.maybeSingle()
    if (storeErr) throw storeErr
    if (!store) {
      return json({ error: 'store_id is not a store of this tenant', store_id }, 404)
    }
    if (!canAccessStore(auth.ctx, store.id)) return json({ error: STORE_REFUSAL }, 403)

    // SAP side: unrestricted-use stock per material at the store's plant.
    const adapter = await AdapterFactory.getAdapterForTenant(tenantId, db)
    const sap = await adapter.reconcileStock(store.sap_plant_code ?? store.id)

    // Local side.
    const [materials, positions] = await Promise.all([
      readAll((from, to) => db
        .from('material_master')
        .select('id, sku, erp_material_number, description, standard_price')
        .eq('tenant_id', tenantId)
        .order('id')
        .range(from, to)),
      readAll((from, to) => db
        .from('inventory_position')
        .select('material_id, sku, product_name, estimated_on_hand')
        .eq('tenant_id', tenantId)
        .eq('location_id', store.id)
        .order('material_id')
        .range(from, to)),
    ])

    const byErpNumber = new Map<string, any>()
    const bySku = new Map<string, any>()
    for (const m of materials) {
      if (m.erp_material_number) byErpNumber.set(normalizeMaterialNumber(m.erp_material_number), m)
      if (m.sku) bySku.set(normalizeMaterialNumber(m.sku), m)
    }
    const materialById = new Map<string, any>(materials.map((m: any) => [m.id, m]))
    const positionByMaterial = new Map<string, any>(positions.map((p: any) => [p.material_id, p]))

    const lines = new Map<string, ReconciliationLine>()
    const unmapped: Array<{ sap_material: string; sap_qty: number }> = []
    for (const d of sap.discrepancies) {
      const key = normalizeMaterialNumber(d.sku)
      const m = byErpNumber.get(key) ?? bySku.get(key)
      if (!m) {
        unmapped.push({ sap_material: d.sku, sap_qty: d.erp_qty })
        continue
      }
      const prev = lines.get(m.id)
      const pos = positionByMaterial.get(m.id)
      lines.set(m.id, {
        materialId: m.id,
        sku: pos?.sku ?? m.sku,
        productName: pos?.product_name ?? m.description ?? null,
        expectedQty: Number(pos?.estimated_on_hand ?? 0),
        sapQty: (prev?.sapQty ?? 0) + Number(d.erp_qty ?? 0),
        unitPrice: m.standard_price != null ? Number(m.standard_price) : null,
      })
    }
    // SmartStock holds stock that SAP does not report at this plant.
    for (const p of positions) {
      if (lines.has(p.material_id)) continue
      const m = materialById.get(p.material_id)
      lines.set(p.material_id, {
        materialId: p.material_id,
        sku: p.sku,
        productName: p.product_name ?? m?.description ?? null,
        expectedQty: Number(p.estimated_on_hand ?? 0),
        sapQty: 0,
        unitPrice: m?.standard_price != null ? Number(m.standard_price) : null,
      })
    }

    let scoped = Array.from(lines.values())
    if (sku) {
      const wanted = normalizeMaterialNumber(String(sku))
      scoped = scoped.filter((l) => {
        const m = materialById.get(l.materialId)
        return normalizeMaterialNumber(l.sku) === wanted ||
          (m?.erp_material_number && normalizeMaterialNumber(m.erp_material_number) === wanted)
      })
    }

    const erpTotal = scoped.reduce((s, l) => s + l.sapQty, 0)
    const localTotal = scoped.reduce((s, l) => s + l.expectedQty, 0)

    let summary
    if (persist) {
      summary = await persistReconciliations(db, {
        tenantId,
        locationId: store.id,
        plantCode: store.sap_plant_code ?? null,
        source: 'erp-reconciliation',
        lines: scoped,
        // SAP's last POS posting is read once for this run (stored in sap_pos_posting_watermarks).
        adapter,
      })
    } else {
      // Preview: unposted scraps and POS timing are not looked up, so nothing is "explained".
      const previewLines = scoped.map((l) => ({
        ...classifyVariance({ expectedQty: l.expectedQty, sapQty: l.sapQty, unitPrice: l.unitPrice }),
        material_id: l.materialId, sku: l.sku, expected_qty: l.expectedQty, sap_qty: l.sapQty,
        pending_scrap_qty: 0, operational_case_id: null,
      }))
      summary = {
        reconciled: previewLines.length,
        matched: previewLines.filter((l) => l.status === 'MATCHED').length,
        explained: 0,
        unexplained: previewLines.filter((l) => l.status === 'UNEXPLAINED_VARIANCE').length,
        cases_opened: 0,
        cases_updated: 0,
        lines: previewLines,
      }
    }

    if (persist && summary.unexplained > 0) {
      const { data: activeConfig } = await db
        .from('erp_configurations')
        .select('id')
        .eq('tenant_id', tenantId)
        .eq('connection_status', 'active')
        .limit(1)
        .maybeSingle()

      await db.from('sync_audit_log').insert({
        tenant_id: tenantId,
        erp_config_id: activeConfig?.id ?? undefined,
        entity_type: 'stock_reconciliation',
        erp_key: sku || store.sap_plant_code || store.id,
        action: 'CONFLICT',
        old_values: { local_total: localTotal },
        new_values: { erp_total: erpTotal, unexplained_materials: summary.unexplained },
        conflict_strategy: 'manual_review',
        conflict_reason: `${summary.unexplained} material(s) with unexplained variance at ${store.name ?? store.id}`,
      })
    }

    const differences = summary.lines.filter((l) => l.status !== 'MATCHED')
    return json({
      status: 'completed',
      persisted: persist,
      tenant_id: tenantId,
      store: { id: store.id, name: store.name, sap_plant_code: store.sap_plant_code },
      sku: sku ?? null,
      erp_total: erpTotal,
      local_total: localTotal,
      variance: Math.round((erpTotal - localTotal) * 10000) / 10000,
      reconciled: summary.reconciled,
      matched: summary.matched,
      explained: summary.explained,
      unexplained: summary.unexplained,
      cases_opened: summary.cases_opened,
      cases_updated: summary.cases_updated,
      unmapped_sap_materials: { count: unmapped.length, sample: unmapped.slice(0, 50) },
      discrepancies: differences.slice(0, 200),
      discrepancies_truncated: differences.length > 200,
    })
  } catch (error) {
    console.error('[erp-reconciliation] Execution error:', error)
    return json({ error: (error as Error).message }, 500)
  }
})

function supabase() {
  return createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  )
}
