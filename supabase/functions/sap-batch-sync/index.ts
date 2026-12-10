// Supabase Edge Function: sap-batch-sync
//
// RETIRED. docs/DECISIONS.md decision 0: SmartStock reads SAP and writes only
// purchase requisitions. This function used to post goods movements and
// purchase orders to SAP; it now refuses every request with HTTP 410 and sends
// nothing. Purchase requisitions go through erp-batch-execute (batch) and
// erp-emergency-po (urgent). The SAP connector refuses goods-movement and
// purchase-order writes unless an administrator deliberately allows them in
// erp_configurations.metadata.sap_write_policy.allow.

import "jsr:@supabase/functions-js/edge-runtime.d.ts"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-tenant-id',
}

export const REFUSAL_MESSAGE =
  'SmartStock does not post goods movements or purchase orders to SAP; see docs/DECISIONS.md decision 0'

Deno.serve((req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }
  return new Response(
    JSON.stringify({ status: 'refused', error: REFUSAL_MESSAGE }),
    { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 410 },
  )
})
