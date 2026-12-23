// /supabase/functions/daily-count-list/index.ts

import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { withResilienceHandler, corsHeaders } from '../_shared/middleware/resilience.ts'
import { canAccessStore, STORE_REFUSAL, requireAuth, resolveTenantScope, authFailureResponse } from '../_shared/security/require-auth.ts'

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
  const body = await r.json().catch(() => ({}));
  const store_id = body.store_id;
  const limit = Math.min(100, Math.max(1, Number(body.limit) || 15));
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

  // Read beyond the limit so items already counted today can be dropped
  // without leaving the list short.
  const { data: recommendations, error } = await supabase
    .from('daily_count_recommendations')
    .select('*')
    .eq('tenant_id', tenant_id)
    .eq('store_id', store_id)
    .in('recommendation', ['COUNT_TODAY', 'COUNT_THIS_WEEK'])
    .order('priority_score', { ascending: false })
    .order('material_id', { ascending: true })
    .limit(Math.min(500, limit * 4));

  if (error) throw error;

  const today = new Date().toISOString().split('T')[0];
  const notCountedToday = (recommendations ?? []).filter(
    (rec: any) => !rec.last_counted_at || String(rec.last_counted_at).slice(0, 10) < today
  );
  const items = notCountedToday.slice(0, limit);

  return new Response(JSON.stringify({
    date: today,
    total_recommended: notCountedToday.length,
    remaining: items.length,
    items: items.map((item: any) => {
      const variance = Number(item.last_variance_abs_pct ?? 0);
      const days = item.days_since_last_count;
      return {
        material_id: item.material_id,
        sku: item.sku,
        description: item.description,
        current_stock: Number(item.current_calculated_stock),
        priority_score: Number(item.priority_score),
        reason: variance > 10
          ? `Last count had ${variance.toFixed(0)}% variance`
          : item.abc_class === 'A'
          ? 'High-value item - weekly count required'
          : days == null
          ? 'Never counted'
          : `Last counted ${days} days ago`,
        abc_class: item.abc_class,
        days_since_last_count: days,
      };
    }),
  }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 });
}));
