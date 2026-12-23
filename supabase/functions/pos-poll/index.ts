// Fetches sales from tills that do not push them (Zettle, SumUp, Lightspeed R-Series).
//   POST { "config_id"?: uuid }   service (scheduler) or a manager

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { canAccessStore, authFailureResponse, hasRole, MANAGER_ROLES, requireAuth, resolveTenantScope } from "../_shared/security/require-auth.ts";
import { POLLERS, PollingConfig, runPoll } from "../_shared/pos/polling/run.ts";

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'Method Not Allowed' }, 405);

  const auth = await requireAuth(req, { allowService: true });
  if (!auth.ok) return authFailureResponse(auth, cors);
  if (auth.ctx.kind === 'user' && !hasRole(auth.ctx, MANAGER_ROLES)) {
    return json({ error: 'Forbidden: a manager role is required to fetch till sales' }, 403);
  }
  const scope = resolveTenantScope(auth.ctx, req.headers.get('x-tenant-id'));
  if (!scope.ok) return authFailureResponse(scope, cors);

  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const body = await req.json().catch(() => ({}));

  let query = supabase.from('pos_configurations')
    .select('id, tenant_id, store_id, pos_type, pos_name, api_key, api_secret, is_active, activation_mode, config, shadow_transactions_processed, created_at, poll_cursor')
    .eq('tenant_id', scope.tenantId)
    .eq('is_active', true)
    .neq('activation_mode', 'DISABLED')
    .in('pos_type', Object.keys(POLLERS));
  if (body.config_id) query = query.eq('id', String(body.config_id));
  const { data, error } = await query.limit(20);
  if (error) return json({ error: error.message }, 500);

  const results = [];
  const mine = ((data ?? []) as PollingConfig[]).filter((c) => canAccessStore(auth.ctx, c.store_id));
  for (const config of mine) results.push(await runPoll(supabase, config));
  return json({ status: 'completed', connections: results.length, results });
});
