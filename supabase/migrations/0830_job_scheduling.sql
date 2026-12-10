-- 0830_job_scheduling.sql
--
-- Scheduled invocation of SmartStock Edge Functions with pg_cron + pg_net.
--
-- Nothing is scheduled by this migration. SAP jobs must not start running
-- against a system that is still being configured, so an administrator turns
-- scheduling on explicitly once the SAP connection has passed erp-preflight:
--
--   1. Store two Vault secrets (SQL editor, once per project):
--        select vault.create_secret('https://<project-ref>.supabase.co', 'smartstock_project_url');
--        select vault.create_secret('<service-role-key>',               'smartstock_service_role_key');
--   2. Enable the jobs for a tenant:
--        select public.smartstock_enable_schedules('<tenant-uuid>');
--   3. Disable again at any time:
--        select public.smartstock_disable_schedules();
--
-- Cadences follow docs/SAP_INTEGRATION_ARCHITECTURE.md §11.1. Write jobs that
-- create SAP documents (erp-batch-execute, sap-batch-sync) are NOT scheduled
-- here: run them manually (dry_run first) until UAT sign-off.

CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

-- Calls an Edge Function as the service role. Reads URL and key from Vault so
-- neither is stored in a table or in cron.job.command.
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
BEGIN
    SELECT decrypted_secret INTO v_url FROM vault.decrypted_secrets WHERE name = 'smartstock_project_url';
    SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'smartstock_service_role_key';
    IF v_url IS NULL OR v_key IS NULL THEN
        RAISE EXCEPTION 'Vault secrets smartstock_project_url / smartstock_service_role_key are not set';
    END IF;

    RETURN net.http_post(
        url     := v_url || '/functions/v1/' || p_function,
        headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'Authorization', 'Bearer ' || v_key,
            'x-tenant-id', p_tenant_id::text
        ),
        body    := p_body,
        timeout_milliseconds := 30000
    );
END;
$$;

REVOKE ALL ON FUNCTION public.smartstock_invoke_function(TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated;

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
            -- name,                          cron,           function,              body
            ('smartstock-erp-master-sync',    '*/30 * * * *', 'erp-master-sync',     '{"mode":"delta"}'),
            ('smartstock-erp-goods-receipt',  '15 * * * *',   'erp-goods-receipt',   '{}'),
            ('smartstock-erp-reconciliation', '30 2 * * *',   'erp-reconciliation',  '{}'),
            ('smartstock-projection-worker',  '* * * * *',    'projection-worker',   '{}'),
            ('smartstock-case-engine',        '*/5 * * * *',  'case-engine',         '{}'),
            ('smartstock-confidence-engine',  '*/15 * * * *', 'confidence-engine',   '{}'),
            ('smartstock-analytics-refresh',  '10 * * * *',   'analytics-refresh',   '{}')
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

CREATE OR REPLACE FUNCTION public.smartstock_disable_schedules()
RETURNS SETOF TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_name TEXT;
BEGIN
    FOR v_name IN SELECT jobname FROM cron.job WHERE jobname LIKE 'smartstock-%' LOOP
        PERFORM cron.unschedule(v_name);
        RETURN NEXT v_name;
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.smartstock_enable_schedules(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.smartstock_disable_schedules() FROM PUBLIC, anon, authenticated;
