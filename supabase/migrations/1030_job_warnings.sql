-- =============================================================================
-- Migration 1030: warnings when background work fails, history cleanup,
-- daily weather and holidays
-- =============================================================================
-- A failed job used to be silent: the screens looked normal with old figures.
--   * smartstock_invoke_function() notes each call, so its reply can be traced.
--   * smartstock_check_health() runs every 5 minutes, in the database only, so
--     it works when the Edge Functions are what is broken. It keeps one row per
--     open problem in system_warnings, which the app shows as a banner.
--   * smartstock_cleanup() clears old job history every night.
--   * context-ingest (weather, holidays) gets a daily job.
--   * SAP jobs are scheduled only while an SAP connection is active.
-- Applying this changes no schedule: run smartstock_enable_schedules() again.

CREATE TABLE IF NOT EXISTS public.job_requests (
    request_id    BIGINT PRIMARY KEY,
    tenant_id     UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    function_name TEXT NOT NULL,
    sent_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Copied from net._http_response, which pg_net clears after a few hours.
    ok            BOOLEAN,
    detail        TEXT
);
CREATE INDEX IF NOT EXISTS job_requests_recent ON public.job_requests (tenant_id, function_name, sent_at DESC);
ALTER TABLE public.job_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.job_requests FROM anon, authenticated;

CREATE TABLE IF NOT EXISTS public.system_warnings (
    tenant_id   UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    key         TEXT NOT NULL,
    store_id    UUID REFERENCES public.stores(id) ON DELETE CASCADE,
    -- Also shown to store and area managers, not only administrators.
    for_managers BOOLEAN NOT NULL DEFAULT false,
    message     TEXT NOT NULL,
    since       TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, key)
);
CREATE TABLE IF NOT EXISTS public.system_health_checks (
    tenant_id  UUID PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
    checked_at TIMESTAMPTZ NOT NULL
);
ALTER TABLE public.system_warnings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_health_checks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.system_warnings, public.system_health_checks FROM anon, authenticated;
GRANT SELECT ON public.system_warnings, public.system_health_checks TO authenticated;

DROP POLICY IF EXISTS system_warnings_read ON public.system_warnings;
CREATE POLICY system_warnings_read ON public.system_warnings FOR SELECT TO authenticated
    USING (tenant_id::text = public.current_tenant_id() AND (
        public.is_tenant_admin() OR public.current_app_role() = 'integration_admin'
        OR (for_managers
            AND public.current_app_role() IN ('store_manager', 'district_manager', 'regional_manager')
            AND public.can_access_store(store_id))));
DROP POLICY IF EXISTS system_health_checks_read ON public.system_health_checks;
CREATE POLICY system_health_checks_read ON public.system_health_checks FOR SELECT TO authenticated
    USING (tenant_id::text = public.current_tenant_id());

CREATE OR REPLACE FUNCTION public.smartstock_invoke_function(
    p_function TEXT,
    p_tenant_id UUID,
    p_body JSONB DEFAULT '{}'::jsonb
)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_url  TEXT;
    v_key  TEXT;
    v_id   BIGINT;
BEGIN
    SELECT decrypted_secret INTO v_url FROM vault.decrypted_secrets WHERE name = 'smartstock_project_url';
    SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'smartstock_service_role_key';
    IF v_url IS NULL OR v_key IS NULL THEN
        RAISE EXCEPTION 'Vault secrets smartstock_project_url / smartstock_service_role_key are not set';
    END IF;

    v_id := net.http_post(
        url     := v_url || '/functions/v1/' || p_function,
        headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'Authorization', 'Bearer ' || v_key,
            'x-tenant-id', p_tenant_id::text
        ),
        body    := p_body,
        timeout_milliseconds := 30000
    );
    INSERT INTO job_requests (request_id, tenant_id, function_name)
    VALUES (v_id, p_tenant_id, p_function)
    ON CONFLICT (request_id) DO UPDATE
        SET tenant_id = excluded.tenant_id, function_name = excluded.function_name,
            sent_at = now(), ok = NULL, detail = NULL;
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.smartstock_invoke_function(TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.smartstock_check_health(p_tenant UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_open INTEGER;
BEGIN
    UPDATE job_requests j
       SET ok = COALESCE(r.status_code BETWEEN 200 AND 299, false),
           detail = CASE WHEN r.status_code BETWEEN 200 AND 299 THEN NULL
                         ELSE left(COALESCE(r.error_msg, 'HTTP ' || r.status_code || ' ' || r.content, 'no reply'), 300) END
      FROM net._http_response r
     WHERE r.id = j.request_id AND j.ok IS NULL;
    -- No reply at all.
    UPDATE job_requests SET ok = false, detail = 'no reply'
     WHERE ok IS NULL AND sent_at < now() - INTERVAL '10 minutes';

    CREATE TEMP TABLE problems (key TEXT, store_id UUID, for_managers BOOLEAN, message TEXT, since TIMESTAMPTZ) ON COMMIT DROP;

    -- A job whose last three calls failed; a daily job after one failure.
    INSERT INTO problems
    SELECT 'job:' || function_name, NULL, false,
           format('The background job "%s" is failing: %s', function_name, (array_agg(detail ORDER BY sent_at DESC))[1]),
           min(sent_at)
      FROM (SELECT *, row_number() OVER (PARTITION BY function_name ORDER BY sent_at DESC) AS n
              FROM job_requests
             WHERE tenant_id = p_tenant AND ok IS NOT NULL AND sent_at > now() - INTERVAL '26 hours') t
     WHERE n <= CASE WHEN function_name IN ('context-ingest', 'erp-reconciliation', 'erp-batch-stock-sync') THEN 1 ELSE 3 END
     GROUP BY function_name
    HAVING bool_and(NOT ok)
       AND count(*) = CASE WHEN function_name IN ('context-ingest', 'erp-reconciliation', 'erp-batch-stock-sync') THEN 1 ELSE 3 END;

    -- A schedule that cannot even send its call (missing vault secret, say).
    INSERT INTO problems
    SELECT 'cron:' || jobname, NULL, false,
           format('The schedule "%s" cannot run: %s', jobname, left(return_message, 300)), start_time
      FROM (SELECT DISTINCT ON (j.jobid) j.jobname, d.status, d.return_message, d.start_time
              FROM cron.job j JOIN cron.job_run_details d ON d.jobid = j.jobid
             WHERE j.active AND j.jobname LIKE 'smartstock-%' AND d.status IN ('succeeded', 'failed')
             ORDER BY j.jobid, d.start_time DESC) last
     WHERE status = 'failed';

    -- Stock changes waiting or failed: figures on screen are behind.
    INSERT INTO problems
    SELECT 'stock:' || location_id, location_id, true,
           format('%s: %s stock change(s) have not been applied, so stock figures are behind.', s.name, count(*)),
           min(q.created_at)
      FROM projection_queue q JOIN stores s ON s.id = q.location_id
     WHERE q.tenant_id = p_tenant
       AND (q.status = 'FAILED' OR (q.status IN ('PENDING', 'PROCESSING') AND q.created_at < now() - INTERVAL '15 minutes'))
     GROUP BY location_id, s.name;

    -- A till that has sent sales before and then stopped. 40 hours allows for
    -- a shop that is closed on Sunday.
    INSERT INTO problems
    SELECT 'till:' || p.id, p.store_id, true,
           CASE WHEN p.last_poll_error IS NOT NULL
                THEN format('%s: sales cannot be fetched from "%s": %s', s.name, p.pos_name, left(p.last_poll_error, 200))
                ELSE format('%s: no sales received from "%s" since %s.', s.name, p.pos_name,
                            to_char(p.last_seen_at AT TIME ZONE
                                COALESCE((SELECT name FROM pg_timezone_names WHERE name = s.timezone), 'UTC'), 'DD Mon HH24:MI')) END,
           COALESCE(p.last_seen_at, now())
      FROM pos_configurations p JOIN stores s ON s.id = p.store_id
     WHERE p.tenant_id = p_tenant AND p.is_active AND p.activation_mode <> 'DISABLED'
       AND (p.last_poll_error IS NOT NULL OR p.last_seen_at < now() - INTERVAL '40 hours');

    -- Items whose planning failed every attempt today.
    INSERT INTO problems
    SELECT 'planning:' || job, NULL, false,
           format('Planning step "%s" failed for %s item(s): %s', job, count(*), left(min(last_error), 200)),
           min(claimed_at)
      FROM planning_job_state
     WHERE tenant_id = p_tenant AND attempts >= 3 AND last_error IS NOT NULL
       AND claimed_at > now() - INTERVAL '26 hours'
     GROUP BY job;

    -- Weather or holiday source reporting a problem.
    INSERT INTO problems
    SELECT 'source:' || source_name, NULL, false,
           format('The source "%s" is %s: %s', source_name, lower(status), COALESCE(left(last_error, 200), 'no detail')),
           COALESCE(last_sync_at, now())
      FROM context_source_health
     WHERE tenant_id = p_tenant AND status IN ('DEGRADED', 'OFFLINE');

    DELETE FROM system_warnings w
     WHERE w.tenant_id = p_tenant AND NOT EXISTS (SELECT 1 FROM problems f WHERE f.key = w.key);
    INSERT INTO system_warnings (tenant_id, key, store_id, for_managers, message, since)
    SELECT p_tenant, key, store_id, for_managers, message, COALESCE(since, now()) FROM problems
    ON CONFLICT (tenant_id, key) DO UPDATE SET message = excluded.message;
    GET DIAGNOSTICS v_open = ROW_COUNT;

    INSERT INTO system_health_checks (tenant_id, checked_at) VALUES (p_tenant, now())
    ON CONFLICT (tenant_id) DO UPDATE SET checked_at = excluded.checked_at;
    DROP TABLE problems;
    RETURN v_open;
END;
$$;
REVOKE ALL ON FUNCTION public.smartstock_check_health(UUID) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.smartstock_cleanup()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    DELETE FROM cron.job_run_details WHERE start_time < now() - INTERVAL '7 days';
    DELETE FROM job_requests WHERE sent_at < now() - INTERVAL '3 days';
END;
$$;
REVOKE ALL ON FUNCTION public.smartstock_cleanup() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.smartstock_enable_schedules(p_tenant_id UUID)
RETURNS SETOF TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_job RECORD;
    v_sap BOOLEAN := EXISTS (SELECT 1 FROM erp_configurations
                              WHERE tenant_id = p_tenant_id AND connection_status = 'active');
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
            ('smartstock-context',              '40 3 * * *',   'context-ingest',        '{}'),
            -- Planning: each run takes a few items not yet done today (0970).
            ('smartstock-velocity',             '*/5 * * * *',    'calculate-velocity',  '{"mode":"batch","limit":40}'),
            ('smartstock-demand-forecast',      '1-59/5 * * * *', 'demand-forecast',     '{"mode":"batch","limit":15}'),
            ('smartstock-forecast-evaluation',  '2-59/5 * * * *', 'forecast-evaluation', '{"mode":"batch","limit":40}'),
            ('smartstock-reorder-engine',       '4-59/5 * * * *', 'reorder-engine',      '{"mode":"batch","limit":25}')
        ) AS j(name, schedule, fn, body)
    LOOP
        IF v_job.fn LIKE 'erp-%' AND NOT v_sap THEN
            PERFORM cron.unschedule(jobname) FROM cron.job WHERE jobname = v_job.name;
            CONTINUE;
        END IF;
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

    PERFORM cron.schedule('smartstock-health-check', '3-59/5 * * * *',
        format('select public.smartstock_check_health(%L::uuid)', p_tenant_id));
    RETURN NEXT 'smartstock-health-check';
    PERFORM cron.schedule('smartstock-cleanup', '20 3 * * *', 'select public.smartstock_cleanup()');
    RETURN NEXT 'smartstock-cleanup';
END;
$$;
REVOKE ALL ON FUNCTION public.smartstock_enable_schedules(UUID) FROM PUBLIC, anon, authenticated;
