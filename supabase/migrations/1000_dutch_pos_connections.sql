-- =============================================================================
-- Migration 1000: till systems used in the Netherlands
-- =============================================================================
-- Adds Mplus (push) and Zettle, SumUp, Lightspeed R-Series (fetched by
-- pos-poll), and the columns a fetching run needs.

ALTER TABLE public.pos_configurations DROP CONSTRAINT IF EXISTS pos_configurations_pos_type_check;
ALTER TABLE public.pos_configurations ADD CONSTRAINT pos_configurations_pos_type_check
  CHECK (pos_type IN (
    'webhook_cloud', 'polling_legacy', 'file_drop', 'sap_cAR', 'square', 'shopify', 'lightspeed',
    'manual_entry', 'mplus', 'zettle', 'sumup', 'lightspeed_r'
  ));

ALTER TABLE public.pos_configurations
  ADD COLUMN IF NOT EXISTS poll_cursor TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS poll_locked_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_poll_error TEXT;

-- Secrets stay unreadable (0850); these are status fields for the screen.
GRANT SELECT (poll_cursor, last_poll_error, created_at) ON public.pos_configurations TO authenticated;

-- The schedule list of 0970, with the till fetch added. Nothing is switched on here.
CREATE OR REPLACE FUNCTION public.smartstock_enable_schedules(p_tenant_id UUID)
RETURNS SETOF TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_job RECORD;
BEGIN
    FOR v_job IN
        SELECT * FROM (VALUES
            -- name,                            cron,           function,                body
            ('smartstock-erp-master-sync',      '*/30 * * * *', 'erp-master-sync',       '{"mode":"delta"}'),
            ('smartstock-erp-goods-receipt',    '15 * * * *',   'erp-goods-receipt',     '{}'),
            ('smartstock-erp-reconciliation',   '30 2 * * *',   'erp-reconciliation',    '{}'),
            ('smartstock-erp-batch-stock-sync', '50 2 * * *',   'erp-batch-stock-sync',  '{}'),
            ('smartstock-projection-worker',    '* * * * *',    'projection-worker',     '{}'),
            ('smartstock-pos-poll',             '*/5 * * * *',  'pos-poll',              '{}'),
            ('smartstock-case-engine',          '*/5 * * * *',  'case-engine',           '{}'),
            ('smartstock-confidence-engine',    '*/15 * * * *', 'confidence-engine',     '{}'),
            ('smartstock-analytics-refresh',    '10 * * * *',   'analytics-refresh',     '{}'),
            -- Planning: each run takes a few items not yet done today (0970).
            ('smartstock-velocity',             '*/5 * * * *',    'calculate-velocity',  '{"mode":"batch","limit":40}'),
            ('smartstock-demand-forecast',      '1-59/5 * * * *', 'demand-forecast',     '{"mode":"batch","limit":15}'),
            ('smartstock-forecast-evaluation',  '2-59/5 * * * *', 'forecast-evaluation', '{"mode":"batch","limit":40}'),
            ('smartstock-reorder-engine',       '4-59/5 * * * *', 'reorder-engine',      '{"mode":"batch","limit":25}')
        ) AS j(name, schedule, fn, body)
    LOOP
        PERFORM cron.schedule(
            v_job.name,
            v_job.schedule,
            format(
                'select public.smartstock_invoke_function(%L, %L::uuid, %L::jsonb || jsonb_build_object(''tenant_id'', %L))',
                v_job.fn, p_tenant_id, v_job.body, p_tenant_id
            )
        );
        RETURN NEXT v_job.name;
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.smartstock_enable_schedules(UUID) FROM PUBLIC, anon, authenticated;
