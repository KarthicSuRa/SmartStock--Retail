// Supabase Edge Function: pwa-offline-sync
// Replays offline PWA submissions (damage logs, stock counts).
//   * A damage log becomes a canonical DAMAGE event sent through the ingestion
//     gateway, so it is validated, deduplicated and projected like every other
//     stock movement.
//   * A stock count is recorded in physical_counts, exactly like an online one:
//     a difference waits for a manager's approval and changes no stock.
//
// Response contract for the PWA queue:
//   * 200 when every item was accepted, was a duplicate, or was permanently
//     rejected (unknown store/SKU, bad quantity). Rejections are listed so the
//     client can drop them instead of retrying forever.
//   * 502 when any item failed for a transient reason; the client keeps the
//     batch and retries. Replays are safe because each item carries a stable id.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { STORE_REFUSAL, canAccessStore, requireAuth, resolveTenantScope, authFailureResponse } from "../_shared/security/require-auth.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

const ACTIONS: Record<string, 'DAMAGE' | 'PHYSICAL_COUNT'> = {
  damage_log: 'DAMAGE',
  stock_count: 'PHYSICAL_COUNT',
  physical_count: 'PHYSICAL_COUNT',
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status,
  })
}

async function stableId(parts: unknown[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(parts))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest)).slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('')
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  const auth = await requireAuth(req, { allowService: true })
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)
  const scope = resolveTenantScope(auth.ctx, req.headers.get('x-tenant-id'))
  if (!scope.ok) return authFailureResponse(scope, corsHeaders)
  const tenantId = scope.tenantId
  if (auth.ctx.role === 'auditor') return json({ error: 'Forbidden: the auditor role is read-only' }, 403)

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    const payload = await req.json().catch(() => ({}))
    const { action_type, items } = payload
    const eventType = ACTIONS[String(action_type)]
    if (!eventType) return json({ error: `Unsupported action_type: ${action_type}` }, 400)
    if (!Array.isArray(items) || items.length === 0) return json({ error: 'items array required' }, 400)
    if (items.length > 200) return json({ error: 'At most 200 items per request' }, 400)

    const { data: stores, error: storeErr } = await supabase
      .from('stores')
      .select('id')
      .eq('tenant_id', tenantId)
    if (storeErr) throw storeErr
    const storeIds = new Set((stores ?? []).map((s: { id: string }) => s.id))

    const skus = [...new Set(items.map((i: any) => i?.sku).filter(Boolean))]
    const { data: materials, error: matErr } = skus.length
      ? await supabase.from('material_master').select('id, sku, base_uom').eq('tenant_id', tenantId).in('sku', skus)
      : { data: [], error: null }
    if (matErr) throw matErr
    const materialBySku = new Map((materials ?? []).map((m: any) => [m.sku, m]))

    const rejected: Array<{ index: number; reason: string }> = []
    const envelopes: Array<{ index: number; event: Record<string, unknown> }> = []

    items.forEach((item: any, index: number) => {
      const storeId = item?.store_id ?? item?.storeId
      const material = materialBySku.get(item?.sku)
      const qty = Number(item?.quantity)
      const at = item?.scanned_at ?? item?.scannedAt
      if (!storeId || !storeIds.has(storeId)) return rejected.push({ index, reason: 'Unknown store for this tenant' })
      if (!canAccessStore(auth.ctx, storeId)) return rejected.push({ index, reason: STORE_REFUSAL })
      if (!material) return rejected.push({ index, reason: `SKU ${item?.sku ?? '(none)'} is not in the material master` })
      if (!Number.isFinite(qty) || qty < 0 || (eventType === 'DAMAGE' && qty === 0)) {
        return rejected.push({ index, reason: 'Quantity must be a positive number' })
      }
      if (!at || Number.isNaN(Date.parse(at))) return rejected.push({ index, reason: 'scanned_at is missing or not a date' })
      envelopes.push({
        index,
        event: {
          event_type: eventType,
          location_id: storeId,
          material_id: material.id,
          // DAMAGE removes stock; for a count this is the counted quantity.
          quantity_delta: eventType === 'DAMAGE' ? -Math.abs(qty) : qty,
          unit_of_measure: item?.uom ?? material.base_uom ?? 'PC',
          business_timestamp: new Date(at).toISOString(),
          reference_type: eventType === 'DAMAGE' ? 'DAMAGE_LOG' : 'CYCLE_COUNT',
          reference_id: item?.reference_id ?? null,
          raw_payload: { sku: item.sku, reason: item?.reason ?? null, offline: true },
          metadata: { posted_by: auth.ctx.userId ?? 'service', reason: item?.reason ?? null, channel: 'pwa-offline' },
        },
      })
    })

    for (const e of envelopes) {
      const item = items[e.index]
      e.event.source_event_id = item?.client_id
        ? String(item.client_id)
        : await stableId([action_type, e.event.location_id, e.event.material_id, e.event.quantity_delta, e.event.business_timestamp])
    }

    let accepted = 0
    let duplicates = 0
    const failed: Array<{ index: number; reason: string }> = []

    // Counts never enter the stock ledger here: the database compares each with
    // SmartStock's figure and opens an approval case for a difference.
    if (envelopes.length && eventType === 'PHYSICAL_COUNT') {
      for (const { index, event } of envelopes) {
        const { error } = await supabase.from('physical_counts').insert({
          tenant_id: tenantId,
          store_id: event.location_id,
          material_id: event.material_id,
          counted_by: auth.ctx.userId ?? null,
          counted_at: event.business_timestamp,
          physical_qty: event.quantity_delta,
          system_qty: 0, // replaced by SmartStock's own figure in the database
          count_method: 'manual',
          notes: 'Counted offline',
          client_ref: event.source_event_id,
        })
        if (!error) { accepted++; continue }
        // A replay is refused by the unique id, or by its own pending approval.
        const { data: earlier } = await supabase.from('physical_counts').select('id')
          .eq('tenant_id', tenantId).eq('client_ref', event.source_event_id).maybeSingle()
        if (earlier) duplicates++
        else if (error.code === 'P0001') rejected.push({ index, reason: error.message })
        else failed.push({ index, reason: error.message })
      }
    } else if (envelopes.length) {
      const res = await fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/ingestion-gateway`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`,
          'Content-Type': 'application/json',
          'x-source-system': 'PWA',
          'x-tenant-id': tenantId,
        },
        body: JSON.stringify(envelopes.map((e) => e.event)),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok && res.status !== 207) {
        return json({ status: 'failed', error: body?.error ?? `Ingestion gateway returned ${res.status}` }, 502)
      }
      const results: any[] = envelopes.length === 1 ? [body] : (body?.results ?? [])
      results.forEach((r, i) => {
        const index = envelopes[i].index
        if (r?.status === 'ACCEPTED') accepted++
        else if (r?.status === 'DUPLICATE') duplicates++
        else if (r?.status === 'INVALID') rejected.push({ index, reason: (r.validation_errors ?? []).join('; ') || 'Invalid event' })
        else failed.push({ index, reason: r?.message ?? r?.error ?? 'Not accepted by the ingestion gateway' })
      })
    }

    return json(
      {
        status: failed.length ? 'retry' : 'synced',
        action_type,
        tenant_id: tenantId,
        processed: items.length,
        synced: accepted,
        duplicates,
        rejected,
        failed,
      },
      failed.length ? 502 : 200,
    )
  } catch (error) {
    console.error('[pwa-offline-sync] Execution error:', error)
    return json({ error: (error as Error).message }, 500)
  }
})
