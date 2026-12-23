// Supabase Edge Function: erp-emergency-po
// Urgent requisition endpoint. The function name is kept for compatibility.
//
// docs/DECISIONS.md decision 0: SmartStock writes only purchase requisitions to
// SAP, so this no longer creates a purchase order.
//   * Level 1 (purchasing_settings.mode = RECOMMEND, also when no row exists):
//     the urgent requisition is approved and left for a buyer to raise in SAP.
//   * Level 2 (SAP_REQUISITIONS): it is sent to SAP at once as ONE purchase
//     requisition, unless the sap_batch_execute control is paused, in which case
//     it is approved and waits for the next batch.
//
// Response contract (UI):
//   { status: 'staged'|'sent'|'paused', staged_pr_id, erp_pr_number?, note?, error? }
// Errors that happen before a requisition is identified use { error } with a 4xx status.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "https://esm.sh/@supabase/supabase-js@2"
import { AdapterFactory } from "../_shared/erp-adapter/factory.ts"
import { resolvePurchasingMode, sendUrgentRequisition } from "../_shared/procurement/urgent-requisition.ts"
import { loadControls } from "../_shared/automation.ts"
import { canAccessStore, STORE_REFUSAL, requireAuth, authFailureResponse, resolveTenantScope, hasRole, MANAGER_ROLES } from "../_shared/security/require-auth.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status })

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  // Never callable anonymously.
  const auth = await requireAuth(req, { allowService: true })
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    const scope = resolveTenantScope(auth.ctx, req.headers.get('x-tenant-id'))
    if (!scope.ok) return authFailureResponse(scope, corsHeaders)
    const tenantId = scope.tenantId

    // Releasing an urgent requisition ahead of the batch is a manager decision,
    // and the manager must say why.
    if (!hasRole(auth.ctx, MANAGER_ROLES)) {
      return json({ error: 'Forbidden: a manager role is required to raise an urgent requisition' }, 403)
    }

    const payload = await req.json().catch(() => ({}))
    const { staged_pr_id, business_justification } = payload
    // The approver is the authenticated user, never a body field.
    const manager_user_id = auth.ctx.kind === 'user' ? auth.ctx.userId! : (payload.manager_user_id ?? null)
    if (!business_justification || String(business_justification).trim().length < 5) {
      return json({ error: 'business_justification is required' }, 400)
    }
    if (!staged_pr_id) return json({ error: 'staged_pr_id is required' }, 400)

    const { data: staged, error: prError } = await supabase
      .from('staged_prs')
      .select('*')
      .eq('id', staged_pr_id)
      .eq('tenant_id', tenantId)
      .maybeSingle()
    if (prError || !staged) return json({ error: 'Staged PR record not found' }, 404)
    if (!canAccessStore(auth.ctx, staged.store_id)) return json({ error: STORE_REFUSAL }, 403)

    if (staged.fulfillment_method === 'STO') {
      return json({ error: 'This is a transfer between stores, not a purchase. Approve it as a transfer instead.' }, 409)
    }

    // Already sent: return the original answer instead of creating a second requisition.
    if (staged.erp_pr_number) {
      return json({
        status: 'sent', staged_pr_id: staged.id, erp_pr_number: staged.erp_pr_number,
        note: 'This requisition was already sent to SAP; no second requisition was created.',
      }, 200)
    }
    if (staged.status === 'raised_in_sap') {
      return json({
        status: 'staged', staged_pr_id: staged.id,
        note: 'This requisition is already marked as raised in SAP.',
      }, 200)
    }
    if (!['staged', 'manager_review', 'approved'].includes(staged.status)) {
      return json({ error: `This requisition is ${staged.status}; only an open requisition can be raised as urgent` }, 409)
    }

    const mode = await resolvePurchasingMode(supabase, tenantId)
    const controls = mode === 'SAP_REQUISITIONS' ? await loadControls(supabase, tenantId) : null
    const paused = mode === 'SAP_REQUISITIONS' && controls!.sap_batch_execute.paused
    const sendNow = mode === 'SAP_REQUISITIONS' && !paused
    const nowIso = new Date().toISOString()

    // Stage it as an approved, urgent requisition (the existing way a critical
    // item is marked: EMERGENCY_PO + IMMEDIATE + the reason). When sending is
    // paused it rejoins the normal batch once an administrator resumes it.
    const markUrgent = async (executionMode: 'IMMEDIATE' | 'BATCH') => {
      const { error } = await supabase.from('staged_prs').update({
        status: 'approved',
        fulfillment_method: 'EMERGENCY_PO',
        execution_mode: executionMode,
        urgency_reason: `URGENT: ${String(business_justification).trim()}`.slice(0, 200),
        approved_by: staged.approved_by ?? manager_user_id,
        approved_at: staged.approved_at ?? nowIso,
      }).eq('id', staged.id).eq('tenant_id', tenantId)
      if (error) throw error
    }

    const audit = async (erpConfigId: string | null, erpKey: string | null, action: string) => {
      if (!erpConfigId) return
      await supabase.from('sync_audit_log').insert({
        tenant_id: tenantId,
        erp_config_id: erpConfigId,
        entity_type: 'urgent_requisition',
        erp_key: erpKey,
        action,
        new_values: {
          staged_pr_id: staged.id, manager_user_id, business_justification,
          mode, amount: staged.estimated_total_price,
        },
        processed_by: manager_user_id || 'system',
      })
    }

    if (!sendNow) {
      await markUrgent(paused ? 'BATCH' : 'IMMEDIATE')
      const note = paused
        ? `Sending requisitions to SAP is paused by an administrator${controls!.sap_batch_execute.reason ? ` (${controls!.sap_batch_execute.reason})` : ''}. ` +
          'The urgent requisition is approved and will go to SAP in the next batch once sending is resumed.'
        : 'Purchasing is in Recommend mode: nothing was sent to SAP. The urgent requisition is approved; raise it in SAP now and mark it Raised in SAP.'
      return json({ status: paused ? 'paused' : 'staged', staged_pr_id: staged.id, note }, 200)
    }

    // ---- Level 2: send ONE purchase requisition now ----------------------
    const [{ data: vendor }, { data: store }, { data: erpConfig }] = await Promise.all([
      staged.vendor_id
        ? supabase.from('vendor_master').select('vendor_code, is_blocked_for_purchasing').eq('id', staged.vendor_id).eq('tenant_id', tenantId).maybeSingle()
        : Promise.resolve({ data: null }),
      supabase.from('stores').select('sap_plant_code').eq('id', staged.store_id).eq('tenant_id', tenantId).maybeSingle(),
      supabase.from('erp_configurations').select('id').eq('tenant_id', tenantId).eq('connection_status', 'active').maybeSingle(),
    ])
    const problem =
      vendor?.is_blocked_for_purchasing ? `Vendor ${vendor.vendor_code} is blocked for purchasing in SAP` :
      !store?.sap_plant_code ? 'The store has no SAP plant code' :
      !erpConfig ? 'No active SAP connection is configured' : null
    if (problem) {
      await markUrgent('IMMEDIATE')
      return json({ status: 'staged', staged_pr_id: staged.id, error: problem, note: 'The urgent requisition is approved but was not sent to SAP.' }, 422)
    }

    const adapter = await AdapterFactory.getAdapterForTenant(tenantId, supabase)
    if (adapter.simulated) {
      await markUrgent('IMMEDIATE')
      return json({
        status: 'staged', staged_pr_id: staged.id,
        error: 'The active ERP configuration resolves to the local mock adapter; no requisition was created and no number was issued.',
        note: 'The urgent requisition is approved but was not sent to SAP.',
      }, 409)
    }

    // One execution_batches row per staged requisition (unique key). A previous
    // attempt whose outcome SAP never confirmed blocks a blind resend.
    const batchKey = `urgent_pr_${staged.id}`
    const { data: previous } = await supabase.from('execution_batches')
      .select('id, status, erp_response_code').eq('tenant_id', tenantId).eq('idempotency_key', batchKey).maybeSingle()
    if (previous?.erp_response_code === 'OUTCOME_UNKNOWN') {
      return json({
        status: 'staged', staged_pr_id: staged.id,
        error: 'An earlier attempt to send this requisition produced no confirmation from SAP. Check SAP for the requisition before sending again.',
      }, 409)
    }

    await markUrgent('IMMEDIATE')
    const sendResult = await sendUrgentRequisition(adapter, {
      stagedPrId: staged.id,
      material: staged.sku,
      plant: store!.sap_plant_code,
      quantity: Number(staged.qty_rounded),
      uom: staged.uom,
      estimatedPrice: staged.estimated_unit_price == null ? undefined : Number(staged.estimated_unit_price),
      createdBy: manager_user_id ?? 'system',
    })
    const succeeded = sendResult.outcome === 'sent'
    const message = sendResult.outcome === 'sent' ? 'Urgent requisition created in SAP' : sendResult.error

    const batchFields = {
      status: succeeded ? 'success' : 'failed',
      items_total: 1,
      items_success: succeeded ? 1 : 0,
      items_failed: succeeded ? 0 : 1,
      total_value: staged.estimated_total_price,
      currency: staged.currency || 'EUR',
      started_at: nowIso,
      completed_at: new Date().toISOString(),
      erp_response_code: sendResult.outcome === 'unknown' ? 'OUTCOME_UNKNOWN' : null,
    }
    let batchId: string | undefined = previous?.id
    if (previous) {
      await supabase.from('execution_batches').update(batchFields).eq('id', previous.id)
    } else {
      const { data: created } = await supabase.from('execution_batches').insert({
        tenant_id: tenantId, erp_config_id: erpConfig!.id, batch_type: 'EMERGENCY_PO',
        idempotency_key: batchKey, ...batchFields,
      }).select('id').single()
      batchId = created?.id
    }
    if (batchId) {
      await supabase.from('execution_batch_items').upsert({
        batch_id: batchId,
        staged_pr_id: staged.id,
        erp_entity_type: 'PurchaseRequisition',
        erp_payload: { stagedPrId: staged.id, material: staged.sku, plant: store!.sap_plant_code, quantity: Number(staged.qty_rounded), uom: staged.uom },
        status: succeeded ? 'success' : 'failed',
        erp_document_number: sendResult.outcome === 'sent' ? sendResult.erp_pr_number : null,
        erp_message: message,
        item_idempotency_key: `urgent_pr_item_${staged.id}`,
      }, { onConflict: 'batch_id,item_idempotency_key' })
    }

    if (sendResult.outcome === 'sent') {
      await supabase.from('staged_prs').update({
        status: 'submitted_to_erp',
        erp_pr_number: sendResult.erp_pr_number,
        erp_document_status: 'ERP_ACCEPTED',
        submitted_at: new Date().toISOString(),
      }).eq('id', staged.id).eq('tenant_id', tenantId)
      await audit(erpConfig!.id, sendResult.erp_pr_number, 'INSERT')
      return json({
        status: 'sent', staged_pr_id: staged.id, erp_pr_number: sendResult.erp_pr_number,
        note: 'Urgent purchase requisition created in SAP.',
      }, 200)
    }

    await audit(erpConfig!.id, null, sendResult.outcome === 'unknown' ? 'OUTCOME_UNKNOWN' : 'REJECTED')
    if (sendResult.outcome === 'unknown') {
      return json({
        status: 'staged', staged_pr_id: staged.id, error: sendResult.error,
        note: 'SAP did not confirm the outcome. Check SAP for the requisition before sending again.',
      }, 409)
    }
    return json({
      status: 'staged', staged_pr_id: staged.id, error: sendResult.error,
      note: 'SAP did not create the requisition. It stays approved and can be sent again.',
    }, 502)

  } catch (error) {
    console.error('[erp-emergency-po] Execution error:', error)
    return json({ error: (error as Error).message }, 500)
  }
})
