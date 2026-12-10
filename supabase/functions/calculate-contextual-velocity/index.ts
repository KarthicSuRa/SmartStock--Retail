// Supabase Edge Function: calculate-contextual-velocity (RETIRED)
//
// This prototype computed velocity from invented inputs: fixed weather for one
// city, a US holiday list, anomaly/holiday flags that defaulted to true, scrap
// records read as supplier delays, and a ledger query without a tenant filter.
// Nothing in the app calls it. Context-adjusted velocity is produced by
// `calculate-velocity` (sales_velocity) with _shared/reorder-engine/
// context-multipliers.ts, which reports missing signals instead of guessing.
//
// It answers 410 Gone so that a stale caller fails loudly instead of receiving
// made-up numbers.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

Deno.serve((req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  return new Response(
    JSON.stringify({
      error: 'calculate-contextual-velocity is retired. Use calculate-velocity; read results from sales_velocity or v_inventory_planning.',
    }),
    { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 410 },
  )
})
