// Supabase Edge Function: procurement-actions
// The human steps of replenishment, each checked against the caller's role:
//
//   stage_from_alert  { alert_id, qty? }        planner  → staged_prs (BATCH)
//   request_transfer  { alert_id, source_store_id, qty }
//                                               planner  → staged_prs (STO)
//   approve_pr        { staged_pr_id, qty? }    manager  → approved, optionally with a new quantity (level 2: sent in the SAP batch;
//                                                 level 1: a buyer raises it in SAP)
//   mark_raised       { staged_pr_id, sap_reference? }
//                                               planner  → raised_in_sap (approved only)
//   release_to_sap    { staged_pr_id, confirm_not_raised: true }
//                                               manager  → approved again now, so the
//                                               level-2 batch sends it (only for approvals
//                                               made before the switch to SAP requisitions)
//   reject_pr         { staged_pr_id, reason }  manager  → rejected
//   acknowledge_alert { alert_id }              planner
//   dismiss_alert     { alert_id, reason }      planner
//
// Transfers between stores (STO) are never posted to SAP by the batch: the
// adapter refuses UB documents. Approving one creates a pick task at the
// sending store and a receiving task at the receiving store.
//
// Quantities are rounded to the vendor's pack and minimum order by the same
// ProcurementGenerator the reorder engine uses; a missing vendor or price is
// an error, never a default.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { ProcurementGenerator } from "../_shared/reorder-engine/procurement-generator.ts"
import { quantityProblem, wholeUnits } from "../_shared/reorder-engine/order-quantity.ts"
import { loadPurchasingSettings, approvalNote } from "../_shared/purchasing-mode.ts"
import { STORE_REFUSAL, canAccessStore,
  requireAuth, authFailureResponse, resolveTenantScope, hasRole, MANAGER_ROLES, PLANNER_ROLES,
} from "../_shared/security/require-auth.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status })

const ACTIVE_ALERT = ['open', 'acknowledged']

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  const auth = await requireAuth(req, { allowService: true })
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)
  const scope = resolveTenantScope(auth.ctx, req.headers.get('x-tenant-id'))
  if (!scope.ok) return authFailureResponse(scope, corsHeaders)
  const tenantId = scope.tenantId
  const userId = auth.ctx.kind === 'user' ? auth.ctx.userId! : null

  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const body = await req.json().catch(() => ({}))
  const action = String(body.action ?? '')

  const needs = (roles: Set<string>, what: string) =>
    hasRole(auth.ctx, roles) ? null : json({ error: `Forbidden: your role cannot ${what}` }, 403)

  try {
    if (action === 'stage_from_alert' || action === 'acknowledge_alert' || action === 'dismiss_alert' || action === 'request_transfer') {
      const denied = needs(PLANNER_ROLES, 'plan replenishment')
      if (denied) return denied
      const { data: alert, error } = await supabase
        .from('reorder_alerts')
        .select('id, store_id, material_id, status, recommended_qty, uom, alert_type, severity, runout_days, current_stock, recommended_method')
        .eq('id', body.alert_id ?? '')
        .eq('tenant_id', tenantId)
        .maybeSingle()
      if (error) throw error
      if (!alert) return json({ error: 'Alert not found' }, 404)
      if (!canAccessStore(auth.ctx, alert.store_id)) return json({ error: STORE_REFUSAL }, 403)
      if (!ACTIVE_ALERT.includes(alert.status)) return json({ error: `This alert is already ${alert.status}` }, 409)

      if (action === 'acknowledge_alert') {
        await supabase.from('reorder_alerts')
          .update({ status: 'acknowledged', acknowledged_by: userId, acknowledged_at: new Date().toISOString() })
          .eq('id', alert.id)
        return json({ status: 'acknowledged' })
      }

      if (action === 'dismiss_alert') {
        const reason = String(body.reason ?? '').trim()
        if (reason.length < 3) return json({ error: 'A reason is required to dismiss an alert' }, 400)
        await supabase.from('reorder_alerts')
          .update({ status: 'dismissed', acknowledged_by: userId, acknowledged_at: new Date().toISOString(), blocked_reason: `Dismissed: ${reason}` })
          .eq('id', alert.id)
        return json({ status: 'dismissed' })
      }

      if (action === 'request_transfer') {
        const qty = Number(body.qty)
        if (!Number.isFinite(qty) || qty <= 0) return json({ error: 'Quantity must be greater than zero' }, 400)
        if (wholeUnits(qty, alert.uom) !== qty) return json({ error: 'Enter a whole number of pieces' }, 400)
        const sourceId = String(body.source_store_id ?? '')
        if (!sourceId || sourceId === alert.store_id) return json({ error: 'Choose another store to transfer from' }, 400)
        const { data: source } = await supabase.from('stores').select('id, name').eq('id', sourceId).eq('tenant_id', tenantId).maybeSingle()
        if (!source) return json({ error: 'Source store not found' }, 404)
        const { data: pos } = await supabase.from('v_inventory_planning')
          .select('available_qty, reorder_point, safety_stock, stock_status, sku, description, unit_cost, uom')
          .eq('store_id', sourceId).eq('material_id', alert.material_id).maybeSingle()
        const spare = pos && pos.stock_status === 'HEALTHY' && (pos.reorder_point != null || pos.safety_stock != null)
          ? Math.floor(Number(pos.available_qty ?? 0) - Math.max(Number(pos.reorder_point ?? 0), Number(pos.safety_stock ?? 0)))
          : 0
        if (qty > spare) {
          return json({ error: `${source.name} can spare ${Math.max(0, spare)} without dropping below its own reorder point` }, 409)
        }
        const { data: pr, error: insErr } = await supabase.from('staged_prs').insert({
          tenant_id: tenantId,
          store_id: alert.store_id,
          material_id: alert.material_id,
          sku: pos!.sku,
          description: pos!.description,
          qty_requested: qty,
          qty_rounded: qty,
          uom: alert.uom ?? pos!.uom ?? 'PC',
          estimated_unit_price: pos!.unit_cost,
          fulfillment_method: 'STO',
          source_store_id: sourceId,
          status: 'staged',
          execution_mode: 'BATCH',
          urgency_reason: `${alert.alert_type}: transfer from ${source.name}`,
          alert_id: alert.id,
          created_by: userId,
        }).select('id').single()
        if (insErr) throw insErr
        await supabase.from('reorder_alerts').update({ status: 'staged', staged_pr_id: pr.id }).eq('id', alert.id)
        return json({ status: 'staged', staged_pr_id: pr.id })
      }

      // stage_from_alert
      const qty = body.qty != null ? Number(body.qty) : Number(alert.recommended_qty)
      if (!Number.isFinite(qty) || qty <= 0) return json({ error: 'Quantity must be greater than zero' }, 400)
      const { data: material } = await supabase
        .from('material_master').select('sku, base_uom').eq('id', alert.material_id).eq('tenant_id', tenantId).maybeSingle()
      if (!material) return json({ error: 'Material not found' }, 404)
      const { data: config } = await supabase
        .from('reorder_config').select('preferred_vendor_id')
        .eq('tenant_id', tenantId).eq('store_id', alert.store_id).eq('material_id', alert.material_id).maybeSingle()

      let stagedPrId: string
      try {
        const result = await new ProcurementGenerator(supabase).generate({
          tenantId,
          storeId: alert.store_id,
          materialId: alert.material_id,
          sku: material.sku,
          currentStock: Number(alert.current_stock ?? 0),
          recommendedQty: qty,
          uom: alert.uom ?? material.base_uom ?? 'PC',
          fulfillmentMethod: 'EXTERNAL_PR',
          vendorId: config?.preferred_vendor_id ?? undefined,
          alertId: alert.id,
          executionMode: 'BATCH',
          urgencyReason: `${alert.alert_type}${alert.runout_days != null ? `: runout in ${Number(alert.runout_days).toFixed(1)} days` : ''}`,
        })
        stagedPrId = result.stagedPrId
      } catch (e) {
        // Typically a missing vendor link or contract price in SAP master data.
        return json({ error: (e as Error).message }, 422)
      }
      await supabase.from('staged_prs').update({ created_by: userId }).eq('id', stagedPrId)
      await supabase.from('reorder_alerts').update({ status: 'staged', staged_pr_id: stagedPrId }).eq('id', alert.id)
      return json({ status: 'staged', staged_pr_id: stagedPrId })
    }

    if (action === 'mark_raised') {
      // Same checks as the mark_raised_in_sap RPC (0910); this function holds the
      // service role, so it applies them itself and writes the audit row.
      const denied = needs(PLANNER_ROLES, 'mark requisitions as raised in SAP')
      if (denied) return denied
      const reference = String(body.sap_reference ?? '').trim()
      if (reference.length > 50) return json({ error: 'The SAP reference is at most 50 characters' }, 400)
      const { data: pr, error } = await supabase
        .from('staged_prs').select('id, status, fulfillment_method, store_id')
        .eq('id', body.staged_pr_id ?? '').eq('tenant_id', tenantId).maybeSingle()
      if (error) throw error
      if (!pr) return json({ error: 'Requisition not found' }, 404)
      if (!canAccessStore(auth.ctx, pr.store_id)) return json({ error: STORE_REFUSAL }, 403)
      if (pr.status !== 'approved') return json({ error: `Only an approved requisition can be marked raised in SAP (this one is ${pr.status})` }, 409)
      if (pr.fulfillment_method === 'STO') return json({ error: 'A transfer is not a purchase requisition; book the stock transport in SAP' }, 409)
      const { data: updated, error: updErr } = await supabase.from('staged_prs')
        .update({ status: 'raised_in_sap', raised_by: userId, raised_at: new Date().toISOString(), sap_reference: reference || null })
        .eq('id', pr.id).eq('status', 'approved').select('id')
      if (updErr) throw updErr
      if (!updated?.length) return json({ error: 'The requisition changed while you were marking it' }, 409)
      const { error: auditErr } = await supabase.from('audit_log').insert({
        tenant_id: tenantId,
        actor_user_id: userId,
        actor_name: userId ?? 'system',
        actor_role: auth.ctx.role ?? null,
        module_key: 'procurement',
        action: 'Requisition marked raised in SAP',
        entity_type: 'staged_pr',
        entity_id: pr.id,
        entity_label: reference || 'no SAP reference',
        outcome: 'success',
      })
      if (auditErr) console.error('[procurement-actions] audit', auditErr)
      return json({ status: 'raised_in_sap' })
    }

    if (action === 'release_to_sap') {
      // Approvals from before the switch to level 2 are not sent automatically:
      // a buyer may already have raised them in SAP by hand. A manager who has
      // checked that it was not raised releases it explicitly.
      const denied = needs(MANAGER_ROLES, 'release requisitions to SAP')
      if (denied) return denied
      if (body.confirm_not_raised !== true) return json({ error: 'Confirm that this requisition was not already raised in SAP by hand' }, 400)
      const settings = await loadPurchasingSettings(supabase, tenantId)
      if (settings.mode !== 'SAP_REQUISITIONS') return json({ error: 'Purchasing is in Recommend mode: raise the requisition in SAP and mark it Raised in SAP' }, 409)
      const { data: pr, error } = await supabase
        .from('staged_prs').select('id, status, approved_at, fulfillment_method, store_id')
        .eq('id', body.staged_pr_id ?? '').eq('tenant_id', tenantId).maybeSingle()
      if (error) throw error
      if (!pr) return json({ error: 'Requisition not found' }, 404)
      if (!canAccessStore(auth.ctx, pr.store_id)) return json({ error: STORE_REFUSAL }, 403)
      if (pr.status !== 'approved') return json({ error: `Only an approved requisition can be released (this one is ${pr.status})` }, 409)
      if (pr.fulfillment_method === 'STO') return json({ error: 'A transfer is not a purchase requisition; book the stock transport in SAP' }, 409)
      const now = new Date().toISOString()
      const { data: updated, error: updErr } = await supabase.from('staged_prs')
        .update({ approved_at: now, approved_by: userId })
        .eq('id', pr.id).eq('status', 'approved').select('id')
      if (updErr) throw updErr
      if (!updated?.length) return json({ error: 'The requisition changed while you were releasing it' }, 409)
      const { error: auditErr } = await supabase.from('audit_log').insert({
        tenant_id: tenantId, actor_user_id: userId, actor_name: userId ?? 'system', actor_role: auth.ctx.role ?? null,
        module_key: 'procurement', action: 'Requisition released to SAP (confirmed not raised by hand)',
        entity_type: 'staged_pr', entity_id: pr.id, entity_label: `approved earlier ${pr.approved_at ?? 'unknown'}`, outcome: 'success',
      })
      if (auditErr) console.error('[procurement-actions] audit', auditErr)
      return json({ status: 'approved', note: 'Sent to SAP in the next requisition batch' })
    }

    if (action === 'approve_pr' || action === 'reject_pr') {
      const denied = needs(MANAGER_ROLES, 'approve requisitions')
      if (denied) return denied
      const { data: pr, error } = await supabase
        .from('staged_prs').select('id, status, alert_id, created_by, fulfillment_method, store_id, source_store_id, material_id, vendor_id, sku, description, qty_rounded, uom')
        .eq('id', body.staged_pr_id ?? '').eq('tenant_id', tenantId).maybeSingle()
      if (error) throw error
      if (!pr) return json({ error: 'Requisition not found' }, 404)
      if (!canAccessStore(auth.ctx, pr.store_id)) return json({ error: STORE_REFUSAL }, 403)
      if (!['staged', 'manager_review'].includes(pr.status)) return json({ error: `This requisition is already ${pr.status}` }, 409)

      if (action === 'approve_pr') {
        // The approver may order more or less than suggested, in the supplier's packs.
        let changed: number | null = null
        if (body.qty != null && Number(body.qty) !== Number(pr.qty_rounded)) {
          changed = Number(body.qty)
          if (pr.fulfillment_method === 'STO') return json({ error: 'Reject the transfer and request it again with the quantity you want' }, 400)
          const { data: link, error: linkErr } = await supabase.from('material_vendor_link')
            .select('min_order_qty, rounding_value').eq('tenant_id', tenantId).eq('material_id', pr.material_id).eq('vendor_id', pr.vendor_id).maybeSingle()
          if (linkErr) throw linkErr
          const problem = quantityProblem(changed, pr.uom, Number(link?.rounding_value), Number(link?.min_order_qty))
          if (problem) return json({ error: `${pr.sku}: ${problem}` }, 400)
          pr.qty_rounded = changed
        }
        const { data: updated } = await supabase.from('staged_prs')
          .update({ status: 'approved', approved_by: userId, approved_at: new Date().toISOString(), ...(changed != null ? { qty_rounded: changed } : {}) })
          .eq('id', pr.id).in('status', ['staged', 'manager_review']).select('id')
        if (!updated?.length) return json({ error: 'The requisition changed while you were approving it' }, 409)
        if (pr.fulfillment_method === 'STO') {
          const { data: stores } = await supabase.from('stores').select('id, name, sap_plant_code')
            .in('id', [pr.store_id, pr.source_store_id]).eq('tenant_id', tenantId)
          const to = stores?.find((s: any) => s.id === pr.store_id)
          const from = stores?.find((s: any) => s.id === pr.source_store_id)
          const item = `${pr.qty_rounded} ${pr.uom ?? ''} ${pr.description ?? pr.sku}`.replace(/\s+/g, ' ')
          const tasks = []
          if (from?.sap_plant_code) tasks.push({ tenant_id: tenantId, plant_code: from.sap_plant_code, title: `Send ${item} to ${to?.name ?? 'store'}`, task_type: 'bin_movement', priority: 'high', sku: pr.sku, created_by: userId, created_source: 'replenishment' })
          if (to?.sap_plant_code) tasks.push({ tenant_id: tenantId, plant_code: to.sap_plant_code, title: `Receive ${item} from ${from?.name ?? 'store'}`, task_type: 'receiving', priority: 'high', sku: pr.sku, created_by: userId, created_source: 'replenishment' })
          if (tasks.length) {
            const { error: taskErr } = await supabase.from('store_tasks').insert(tasks)
            if (taskErr) console.error('[procurement-actions] transfer tasks', taskErr)
          }
          return json({
            status: 'approved',
            note: `Transfer approved. Tasks created for ${from?.name ?? 'the sending store'} and ${to?.name ?? 'this store'}. Book the stock transport in SAP; it is not posted automatically.`,
          })
        }
        // The approval is already recorded; if the level cannot be read, say less.
        const level = await loadPurchasingSettings(supabase, tenantId).catch(() => null)
        return json({ status: 'approved', note: level ? approvalNote(level.mode) : 'Approved' })
      }

      const reason = String(body.reason ?? '').trim()
      if (reason.length < 3) return json({ error: 'A reason is required to reject a requisition' }, 400)
      await supabase.from('staged_prs')
        .update({ status: 'rejected', approved_by: userId, approved_at: new Date().toISOString(), erp_document_status: `REJECTED: ${reason}`.slice(0, 50) })
        .eq('id', pr.id)
      // The need is still there: reopen the alert so it is planned again.
      if (pr.alert_id) await supabase.from('reorder_alerts').update({ status: 'open', staged_pr_id: null }).eq('id', pr.alert_id)
      return json({ status: 'rejected' })
    }

    return json({ error: `Unknown action: ${action}` }, 400)
  } catch (err) {
    console.error('[procurement-actions]', err)
    return json({ error: (err as Error).message }, 500)
  }
})
