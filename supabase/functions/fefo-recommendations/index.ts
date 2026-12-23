// /supabase/functions/fefo-recommendations/index.ts
// FEFO transfer suggestions for one store, one entry per expiring batch.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { withResilienceHandler, corsHeaders } from '../_shared/middleware/resilience.ts'
import { canAccessStore, STORE_REFUSAL, requireAuth, resolveTenantScope, authFailureResponse } from '../_shared/security/require-auth.ts'
import { allocateFefo, FefoRow } from '../_shared/fefo/allocate.ts'

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
);

Deno.serve((req) => withResilienceHandler(req, async (r) => {
  const auth = await requireAuth(r, { allowService: true })
  if (!auth.ok) return authFailureResponse(auth, corsHeaders)
  const scope = resolveTenantScope(auth.ctx, r.headers.get('x-tenant-id'))
  if (!scope.ok) return authFailureResponse(scope, corsHeaders)
  const tenant_id = scope.tenantId
  const { store_id } = await r.json().catch(() => ({}));
  if (!store_id) {
    return new Response(JSON.stringify({ error: 'store_id is required' }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400,
    });
  }
  if (!canAccessStore(auth.ctx, store_id)) {
    return new Response(JSON.stringify({ error: STORE_REFUSAL }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 403,
    });
  }

  // All batch × target rows for this store (the view is one row per target).
  const rows: FefoRow[] = [];
  const PAGE = 1000;
  for (let from = 0; from < 10_000; from += PAGE) {
    const { data, error } = await supabase
      .from('fefo_transfer_recommendations')
      .select('batch_id, sku, description, batch_number, expiry_date, remaining_qty, days_until_expiry, excess_at_risk, target_store_id, target_store_name, target_absorption_capacity, priority, value_at_risk')
      .eq('tenant_id', tenant_id)
      .eq('source_store_id', store_id)
      .order('batch_id')
      .order('target_store_id')
      .range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...((data ?? []) as FefoRow[]));
    if (!data || data.length < PAGE) break;
  }

  const items = allocateFefo(rows);
  const priced = items.filter((i) => i.value_at_risk != null);
  return new Response(JSON.stringify({
    count: items.length,
    // Once per batch. Null when no batch has a standard price.
    total_value_at_risk: priced.length ? priced.reduce((sum, i) => sum + (i.value_at_risk ?? 0), 0) : null,
    unpriced_batches: items.length - priced.length,
    items,
  }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 });
}));
