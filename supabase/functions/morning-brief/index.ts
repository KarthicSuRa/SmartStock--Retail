// /supabase/functions/morning-brief/index.ts
// Daily WhatsApp brief per active store: critical stock (live position),
// orders sent to SAP in the last 24 hours, and batches expiring within 3 days.
// Stores without a manager phone, or a deployment without Twilio, are reported
// as not sent; nothing is sent to a placeholder number.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { withResilienceHandler, corsHeaders } from '../_shared/middleware/resilience.ts'
import { requireServiceCaller, authFailureResponse } from '../_shared/security/require-auth.ts'

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
);

const TWILIO_SID = Deno.env.get('TWILIO_SID');
const TWILIO_TOKEN = Deno.env.get('TWILIO_TOKEN');
const TWILIO_PHONE = Deno.env.get('TWILIO_PHONE');
const APP_BASE_URL = Deno.env.get('APP_BASE_URL');

Deno.serve((req) => withResilienceHandler(req, async () => {
  const auth = await requireServiceCaller(req)
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)

  const { data: stores, error: storeError } = await supabase
    .from('stores')
    .select('id, name, tenant_id, timezone, manager_phone, manager_name')
    .eq('is_active', true);

  if (storeError) throw storeError;

  const results = [];

  for (const store of stores || []) {
    const brief = await generateBrief(store.tenant_id, store.id);
    const message = formatWhatsApp(brief, store.manager_name || 'Manager', store.name);

    let status: 'sent' | 'failed' | 'no_phone' | 'not_configured';
    if (!store.manager_phone) status = 'no_phone';
    else if (!TWILIO_SID || !TWILIO_TOKEN || !TWILIO_PHONE) status = 'not_configured';
    else status = (await sendWhatsApp(store.manager_phone, message)) ? 'sent' : 'failed';
    results.push({ store: store.name, status, sent: status === 'sent', preview: message.substring(0, 120) });
  }

  return new Response(JSON.stringify({ processed: results.length, results }), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    status: 200
  });
}));

async function generateBrief(tenantId: string, storeId: string) {
  const { data: critical, error: critErr } = await supabase
    .from('v_inventory_planning')
    .select('sku, description, uom, available_qty, runout_days')
    .eq('tenant_id', tenantId)
    .eq('store_id', storeId)
    .in('stock_status', ['CRITICAL_RISK', 'STOCKOUT_IMMINENT'])
    .order('runout_days', { ascending: true, nullsFirst: true })
    .limit(5);
  if (critErr) throw critErr;

  // Requisitions that reached SAP in the last 24 hours. These are orders, not
  // confirmed deliveries: SmartStock has no delivery date from SAP yet.
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const { data: ordered } = await supabase
    .from('staged_prs')
    .select('sku, description, qty_rounded, erp_po_number, fulfillment_method')
    .eq('tenant_id', tenantId)
    .eq('store_id', storeId)
    .eq('status', 'completed')
    .gte('created_at', since)
    .limit(5);

  const today = new Date();
  const horizon = new Date(today.getTime() + 3 * 86400_000).toISOString().slice(0, 10);
  const { data: expiry } = await supabase
    .from('inventory_batches')
    .select('batch_number, expiry_date, remaining_qty, uom, material_master(sku, description)')
    .eq('tenant_id', tenantId)
    .eq('store_id', storeId)
    .eq('status', 'active')
    .gt('remaining_qty', 0)
    .lte('expiry_date', horizon)
    .order('expiry_date', { ascending: true })
    .limit(5);

  return { critical: critical || [], ordered: ordered || [], expiry: expiry || [] };
}

function formatWhatsApp(brief: any, managerName: string, storeName: string): string {
  const lines = [
    `👋 Good morning ${managerName}!`,
    `📍 *${storeName}* Morning Operational Brief`,
    ``,
  ];

  if (brief.critical.length > 0) {
    lines.push(`🚨 *${brief.critical.length} Critical Stock Risks:*`);
    brief.critical.forEach((c: any) => {
      const runout = c.runout_days != null ? ` (about ${Number(c.runout_days).toFixed(1)} days left)` : '';
      lines.push(`• ${c.description ?? c.sku} — ${Number(c.available_qty)} ${c.uom ?? 'units'} available${runout}`);
    });
    lines.push(``);
  } else {
    lines.push(`✅ No items at critical level or about to run out.`);
    lines.push(``);
  }

  if (brief.ordered.length > 0) {
    lines.push(`🧾 *Ordered in the last 24 hours:*`);
    brief.ordered.forEach((i: any) => {
      const ref = i.erp_po_number ? `SAP ${i.erp_po_number}` : (i.fulfillment_method ?? 'requisition');
      lines.push(`• ${i.description ?? i.sku} — ${i.qty_rounded} units (${ref})`);
    });
    lines.push(``);
  }

  if (brief.expiry.length > 0) {
    lines.push(`⏰ *Expiring within 3 days:*`);
    brief.expiry.forEach((e: any) => {
      const name = e.material_master?.description ?? e.material_master?.sku ?? 'Item';
      lines.push(`• ${name} — batch ${e.batch_number}, ${Number(e.remaining_qty)} ${e.uom ?? 'units'}, expires ${e.expiry_date}`);
    });
    lines.push(``);
  }

  if (APP_BASE_URL) lines.push(`Open the floor app: ${APP_BASE_URL.replace(/\/$/, '')}/floor`);

  return lines.join('\n');
}

async function sendWhatsApp(to: string, body: string): Promise<boolean> {
  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${btoa(`${TWILIO_SID}:${TWILIO_TOKEN}`)}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        From: `whatsapp:${TWILIO_PHONE}`,
        To: `whatsapp:${to}`,
        Body: body,
      }),
    }
  );

  return response.ok;
}
