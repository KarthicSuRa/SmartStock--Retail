-- =============================================================================
-- Migration 1050: offline count timing, opening hours, warning emails
-- =============================================================================
--   * A count made offline was compared with the stock at the time it was sent,
--     so sales in between showed up as a false difference.
--   * Stores can have opening hours; a silent till is then noticed within three
--     hours of opening time.
--   * New warnings can be emailed. Nothing is sent until someone adds
--     recipients (Store settings) and the vault secret smartstock_email_api_key
--     (a Resend API key).
-- Apply before deploying projection-worker.

-- What SmartStock held at a past moment: today's figure, plus changes from
-- before then that are still waiting, minus changes from after then.
CREATE OR REPLACE FUNCTION public.expected_stock_at(p_tenant uuid, p_store uuid, p_material uuid, p_at timestamptz)
RETURNS numeric LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_now numeric;
    v_change numeric;
BEGIN
    IF EXISTS (SELECT 1 FROM inventory_events
                WHERE tenant_id = p_tenant AND location_id = p_store AND material_id = p_material
                  AND event_type = 'SAP_CHECKPOINT' AND business_timestamp > p_at) THEN
        RAISE EXCEPTION 'SAP has reset the stock of this item since it was counted. Count it again.' USING ERRCODE = 'P0001';
    END IF;
    SELECT estimated_on_hand INTO v_now FROM inventory_position
     WHERE tenant_id = p_tenant AND location_id = p_store AND material_id = p_material;

    SELECT COALESCE(sum(
             CASE WHEN q.status = 'COMPLETED' AND e.business_timestamp > p_at THEN -1
                  WHEN q.status <> 'COMPLETED' AND e.business_timestamp <= p_at THEN 1
                  ELSE 0 END
           * CASE WHEN e.event_type IN ('SALE', 'DAMAGE', 'EXPIRY', 'TRANSFER_OUT')
                      THEN -COALESCE(q.applied_delta, abs(e.quantity_delta), 0)
                  WHEN e.event_type IN ('RETURN', 'SALE_REVERSAL', 'GOODS_RECEIPT', 'TRANSFER_IN')
                      THEN abs(COALESCE(e.quantity_delta, 0))
                  WHEN e.event_type IN ('COUNT_ADJUSTMENT', 'MANUAL_ADJUSTMENT')
                      THEN COALESCE(e.quantity_delta, 0)
                  ELSE 0 END), 0)
      INTO v_change
      FROM inventory_events e JOIN projection_queue q ON q.event_id = e.id
     WHERE e.tenant_id = p_tenant AND e.location_id = p_store AND e.material_id = p_material;

    RETURN GREATEST(COALESCE(v_now, 0) + v_change, 0);
END $$;
REVOKE ALL ON FUNCTION public.expected_stock_at(uuid, uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.physical_count_expected()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
    NEW.counted_at := LEAST(COALESCE(NEW.counted_at, now()), now());
    NEW.system_qty := public.expected_stock_at(NEW.tenant_id, NEW.store_id, NEW.material_id, NEW.counted_at);
    RETURN NEW;
END $$;

-- {"1": ["08:00", "22:00"], ..., "7": null}: Monday is 1; null or missing is closed.
ALTER TABLE public.stores ADD COLUMN IF NOT EXISTS opening_hours jsonb;

CREATE OR REPLACE FUNCTION public.open_time_between(p_hours jsonb, p_zone text, p_from timestamptz, p_to timestamptz)
RETURNS interval LANGUAGE sql STABLE SET search_path = public AS $$
    WITH z AS (SELECT COALESCE((SELECT name FROM pg_timezone_names WHERE name = p_zone), 'UTC') AS zone),
    days AS (
        SELECT d::date AS day, zone, p_hours -> extract(isodow FROM d)::int::text AS h
          FROM z, generate_series((GREATEST(p_from, p_to - INTERVAL '14 days') AT TIME ZONE zone)::date,
                                  (p_to AT TIME ZONE zone)::date, INTERVAL '1 day') d
    )
    SELECT COALESCE(sum(GREATEST(
             LEAST(p_to, (day + (h ->> 1)::time) AT TIME ZONE zone)
           - GREATEST(p_from, (day + (h ->> 0)::time) AT TIME ZONE zone), INTERVAL '0')), INTERVAL '0')
      FROM days WHERE jsonb_typeof(h) = 'array'
$$;

CREATE TABLE IF NOT EXISTS public.alert_settings (
    tenant_id  uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
    recipients text[] NOT NULL DEFAULT '{}',
    sender     text NOT NULL DEFAULT 'SmartStock <onboarding@resend.dev>'
);
ALTER TABLE public.alert_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.alert_settings FROM anon;
GRANT SELECT, INSERT, UPDATE ON public.alert_settings TO authenticated;
DROP POLICY IF EXISTS alert_settings_admin ON public.alert_settings;
CREATE POLICY alert_settings_admin ON public.alert_settings FOR ALL TO authenticated
    USING (tenant_id::text = public.current_tenant_id() AND public.is_tenant_admin())
    WITH CHECK (tenant_id::text = public.current_tenant_id() AND public.is_tenant_admin());

ALTER TABLE public.system_warnings ADD COLUMN IF NOT EXISTS emailed_at timestamptz;

CREATE OR REPLACE FUNCTION public.smartstock_email_warnings(p_tenant uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_key text;
    v_to text[];
    v_from text;
    v_text text;
    v_count integer;
    v_id bigint;
BEGIN
    SELECT recipients, sender INTO v_to, v_from FROM alert_settings WHERE tenant_id = p_tenant;
    IF COALESCE(cardinality(v_to), 0) = 0 THEN RETURN 0; END IF;
    SELECT count(*), string_agg('- ' || message, E'\n' ORDER BY since) INTO v_count, v_text
      FROM system_warnings WHERE tenant_id = p_tenant AND emailed_at IS NULL;
    IF v_count = 0 THEN RETURN 0; END IF;
    SELECT decrypted_secret INTO v_key FROM vault.decrypted_secrets WHERE name = 'smartstock_email_api_key';
    IF v_key IS NULL THEN RETURN 0; END IF;
    v_id := net.http_post(
        url     := 'https://api.resend.com/emails',
        headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_key),
        body    := jsonb_build_object('from', v_from, 'to', to_jsonb(v_to),
                       'subject', format('SmartStock: %s new warning(s)', v_count), 'text', v_text),
        timeout_milliseconds := 15000);
    INSERT INTO job_requests (request_id, tenant_id, function_name) VALUES (v_id, p_tenant, 'warning-email')
    ON CONFLICT (request_id) DO NOTHING;
    UPDATE system_warnings SET emailed_at = now() WHERE tenant_id = p_tenant AND emailed_at IS NULL;
    RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION public.smartstock_email_warnings(uuid) FROM PUBLIC, anon, authenticated;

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
     WHERE n <= CASE WHEN function_name IN ('context-ingest', 'erp-reconciliation', 'erp-batch-stock-sync', 'warning-email') THEN 1 ELSE 3 END
     GROUP BY function_name
    HAVING bool_and(NOT ok)
       AND count(*) = CASE WHEN function_name IN ('context-ingest', 'erp-reconciliation', 'erp-batch-stock-sync', 'warning-email') THEN 1 ELSE 3 END;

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

    -- A till that has sent sales before and then stopped: three hours of
    -- opening time without one, or 40 hours for a store with no hours set.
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
       AND (p.last_poll_error IS NOT NULL
            OR CASE WHEN s.opening_hours IS NULL THEN p.last_seen_at < now() - INTERVAL '40 hours'
                    ELSE public.open_time_between(s.opening_hours, s.timezone, p.last_seen_at, now()) >= INTERVAL '3 hours' END);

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
    PERFORM public.smartstock_email_warnings(p_tenant);
    RETURN v_open;
END;
$$;
REVOKE ALL ON FUNCTION public.smartstock_check_health(UUID) FROM PUBLIC, anon, authenticated;
