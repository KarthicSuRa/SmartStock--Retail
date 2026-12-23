-- 0970_planning_job_schedules.sql
--
-- Scheduled velocity, forecasting, forecast scoring and reordering. An Edge
-- Function call has about 2 seconds of CPU, so each run claims a few store ×
-- material items that have not been done today (store-local date).
--
-- Nothing here writes to SAP. Schedules stay off until
-- smartstock_enable_schedules() is called.

CREATE TABLE IF NOT EXISTS public.planning_job_state (
    tenant_id   UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    job         TEXT NOT NULL CHECK (job IN ('velocity', 'forecast', 'evaluate', 'reorder')),
    store_id    UUID NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
    material_id UUID NOT NULL REFERENCES public.material_master(id) ON DELETE CASCADE,
    run_day     DATE,
    claimed_at  TIMESTAMPTZ,
    finished_at TIMESTAMPTZ,
    attempts    INTEGER NOT NULL DEFAULT 0,
    last_error  TEXT,
    PRIMARY KEY (tenant_id, job, store_id, material_id)
);

ALTER TABLE public.planning_job_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.planning_job_state FROM anon, authenticated;
GRANT SELECT ON public.planning_job_state TO authenticated;
DROP POLICY IF EXISTS planning_job_state_tenant_read ON public.planning_job_state;
CREATE POLICY planning_job_state_tenant_read ON public.planning_job_state
    FOR SELECT TO authenticated
    USING (tenant_id::text = public.current_tenant_id());

-- Today's date in a store's time zone; UTC when unset or unknown.
CREATE OR REPLACE FUNCTION public.planning_local_day(p_zone TEXT)
RETURNS DATE LANGUAGE plpgsql STABLE SET search_path = public AS $$
BEGIN
    RETURN (now() AT TIME ZONE COALESCE(NULLIF(trim(p_zone), ''), 'UTC'))::date;
EXCEPTION WHEN invalid_parameter_value THEN
    RETURN (now() AT TIME ZONE 'UTC')::date;
END;
$$;

-- Due: not run today; or abandoned for 15 minutes; or failed an hour ago.
-- At most 3 attempts a day. Reordering waits for the item's velocity and
-- forecast of the day, unless those have used up their attempts.
CREATE OR REPLACE FUNCTION public.claim_planning_items(p_tenant UUID, p_job TEXT, p_limit INTEGER)
RETURNS TABLE (store_id UUID, material_id UUID)
LANGUAGE plpgsql SET search_path = public AS $$
#variable_conflict use_column
BEGIN
    -- Overlapping runs take turns, so they never claim the same item.
    PERFORM pg_advisory_xact_lock(hashtext('planning:' || p_tenant::text || ':' || p_job));

    RETURN QUERY
    WITH due AS (
        SELECT i.store_id, i.material_id, public.planning_local_day(s.timezone) AS today, j.claimed_at
        FROM public.v_inventory_planning i
        JOIN public.stores s ON s.id = i.store_id
        LEFT JOIN public.planning_job_state j
          ON j.tenant_id = p_tenant AND j.job = p_job
         AND j.store_id = i.store_id AND j.material_id = i.material_id
        WHERE i.tenant_id = p_tenant
          AND i.material_id IS NOT NULL
          AND (
               j.run_day IS NULL
            OR j.run_day < public.planning_local_day(s.timezone)
            OR (j.attempts < 3 AND j.finished_at IS NULL AND j.claimed_at < now() - INTERVAL '15 minutes')
            OR (j.attempts < 3 AND j.last_error IS NOT NULL AND j.claimed_at < now() - INTERVAL '1 hour')
          )
          AND (p_job <> 'reorder' OR 2 = (
                SELECT count(*) FROM public.planning_job_state f
                WHERE f.tenant_id = p_tenant AND f.job IN ('velocity', 'forecast')
                  AND f.store_id = i.store_id AND f.material_id = i.material_id
                  AND f.run_day = public.planning_local_day(s.timezone)
                  AND (f.finished_at IS NOT NULL OR f.attempts >= 3)
          ))
        ORDER BY j.claimed_at ASC NULLS FIRST, i.store_id, i.material_id
        LIMIT GREATEST(p_limit, 0)
    )
    INSERT INTO public.planning_job_state AS t
        (tenant_id, job, store_id, material_id, run_day, claimed_at, attempts)
    SELECT p_tenant, p_job, d.store_id, d.material_id, d.today, now(), 1 FROM due d
    ON CONFLICT (tenant_id, job, store_id, material_id) DO UPDATE SET
        attempts    = CASE WHEN t.run_day = EXCLUDED.run_day THEN t.attempts + 1 ELSE 1 END,
        run_day     = EXCLUDED.run_day,
        claimed_at  = now(),
        finished_at = NULL,
        last_error  = NULL
    RETURNING t.store_id, t.material_id;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_planning_items(UUID, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_planning_items(UUID, TEXT, INTEGER) TO service_role;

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
