-- =============================================================================
-- 0860: Admin hardening, automation controls and the server-side audit trail
--
-- 1. Table writes follow the caller's role. Before this migration every
--    "<table>_tenant_isolation" policy was FOR ALL, so any signed-in user could
--    write any row of their tenant: grant themselves an admin membership,
--    change stock positions, or queue SAP postings. Now:
--      * everyone in the tenant reads,
--      * operational case work (operational_cases, workflow_tasks) stays
--        writable by staff (the screens update them directly),
--      * configuration and master data are written by administrators,
--      * reorder settings by planners and managers,
--      * stock, ledger, queue and engine tables by the server only.
-- 2. Memberships, store assignments and roles: users read their own rows,
--    administrators read all; changes go through the admin-users function.
-- 3. erp_configurations.auth_config (SAP credentials) is not readable by clients.
-- 4. automation_controls: administrators pause automatic ordering, critical
--    auto-release and the scheduled SAP batch. The engines check it.
-- 5. log_user_action(): the app's audit entries are written to audit_log by the
--    server with the caller's identity, instead of living in the browser.
-- 6. Dead-letter retry for administrators (retry_outbox_message).
--
-- Idempotent.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.is_planner()
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
    SELECT COALESCE(public.current_app_role() IN (
        'store_manager', 'district_manager', 'regional_manager', 'buyer', 'supply_chain',
        'system_admin', 'tenant_admin', 'admin', 'integration_admin'), false);
$$;

-- ---------------------------------------------------------------------------
-- 1. Split FOR ALL tenant policies by role
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    t text;
    staff_write text[] := ARRAY['operational_cases', 'workflow_tasks'];
    admin_write text[] := ARRAY[
        'stores', 'tenant_roles', 'erp_configurations', 'erp_config_profiles', 'erp_store_mappings',
        'pos_barcode_rules', 'pos_line_inventory_config', 'pos_location_identity_map', 'pos_product_bom',
        'pos_product_identity_map', 'pos_uom_conversions', 'pos_identity_quarantine',
        'holiday_calendar', 'promotional_calendar', 'context_local_events', 'context_calendar_events',
        'confidence_weight_config', 'material_master', 'material_vendor_link', 'vendor_master',
        'pilot_kpi_baselines'];
    planner_write text[] := ARRAY['reorder_config'];
    server_only text[] := ARRAY[
        'app_performance_metrics', 'approval_policies', 'audit_sessions', 'confidence_calibration_log',
        'context_source_health', 'context_weather_daily', 'dead_letter_queue', 'demand_forecasts',
        'erp_discovery_runs', 'goods_receipts', 'integration_outbox', 'inventory_events', 'inventory_position',
        'inventory_reconciliations', 'lead_time_actuals', 'pos_connector_cursors', 'pos_feed_health',
        'pos_quarantined_events', 'pos_reconciliation_runs', 'pos_shadow_events', 'projection_comparison',
        'projection_queue', 'reconciliation_queue', 'replay_audit_log', 'retry_queue', 'sales_velocity',
        'sto_transfers', 'stock_baselines', 'sync_audit_log', 'sync_conflict_queue', 'sync_state',
        'vendor_lead_time_stats', 'weather_cache'];
    all_tables text[];
BEGIN
    all_tables := staff_write || admin_write || planner_write || server_only;
    FOREACH t IN ARRAY all_tables LOOP
        IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_isolation', t);
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_read', t);
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_staff_write', t);
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_admin_write', t);
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_planner_write', t);
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated '
            'USING (tenant_id::text = public.current_tenant_id())', t || '_tenant_read', t);
    END LOOP;

    FOREACH t IN ARRAY staff_write LOOP
        IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR ALL TO authenticated '
            'USING (tenant_id::text = public.current_tenant_id()) '
            'WITH CHECK (tenant_id::text = public.current_tenant_id())', t || '_staff_write', t);
    END LOOP;

    FOREACH t IN ARRAY admin_write LOOP
        IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR ALL TO authenticated '
            'USING (tenant_id::text = public.current_tenant_id() AND public.is_tenant_admin()) '
            'WITH CHECK (tenant_id::text = public.current_tenant_id() AND public.is_tenant_admin())', t || '_admin_write', t);
    END LOOP;

    FOREACH t IN ARRAY planner_write LOOP
        IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR ALL TO authenticated '
            'USING (tenant_id::text = public.current_tenant_id() AND public.is_planner()) '
            'WITH CHECK (tenant_id::text = public.current_tenant_id() AND public.is_planner())', t || '_planner_write', t);
    END LOOP;
END $$;

-- The browser's performance beacon keeps its own insert-only policy
-- (app_perf_metrics_insert); it is not affected above.

-- ---------------------------------------------------------------------------
-- 2. Identity tables: own rows or administrators; no client writes
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['user_tenant_memberships', 'user_store_assignments'] LOOP
        IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_isolation', t);
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_read', t);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated '
            'USING (tenant_id::text = public.current_tenant_id() AND (user_id = auth.uid() OR public.is_tenant_admin()))',
            t || '_read', t);
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 3. SAP credentials stay on the server
-- ---------------------------------------------------------------------------
DO $$
DECLARE cols text;
BEGIN
    IF to_regclass('public.erp_configurations') IS NULL THEN RETURN; END IF;
    SELECT string_agg(quote_ident(column_name), ', ')
      INTO cols
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'erp_configurations' AND column_name <> 'auth_config';
    EXECUTE 'REVOKE SELECT ON public.erp_configurations FROM authenticated, anon';
    EXECUTE format('GRANT SELECT (%s) ON public.erp_configurations TO authenticated', cols);
END $$;

-- ---------------------------------------------------------------------------
-- 4. Automation controls
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.automation_controls (
    tenant_id   uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    control_key varchar(40) NOT NULL CHECK (control_key IN ('auto_reorder', 'auto_release_critical', 'sap_batch_execute')),
    is_paused   boolean NOT NULL DEFAULT false,
    reason      text,
    updated_by  uuid,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, control_key),
    CHECK (NOT is_paused OR length(trim(coalesce(reason, ''))) >= 5)
);
ALTER TABLE public.automation_controls ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS automation_controls_tenant_read ON public.automation_controls;
CREATE POLICY automation_controls_tenant_read ON public.automation_controls FOR SELECT TO authenticated
    USING (tenant_id::text = public.current_tenant_id());
DROP POLICY IF EXISTS automation_controls_admin_write ON public.automation_controls;
CREATE POLICY automation_controls_admin_write ON public.automation_controls FOR ALL TO authenticated
    USING (tenant_id::text = public.current_tenant_id() AND public.is_tenant_admin())
    WITH CHECK (tenant_id::text = public.current_tenant_id() AND public.is_tenant_admin());
DROP POLICY IF EXISTS automation_controls_service ON public.automation_controls;
CREATE POLICY automation_controls_service ON public.automation_controls FOR ALL TO service_role USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.automation_controls TO authenticated;
GRANT ALL ON public.automation_controls TO service_role;

CREATE OR REPLACE FUNCTION public.automation_controls_stamp()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at := now();
    NEW.updated_by := COALESCE(auth.uid(), NEW.updated_by);
    IF NOT NEW.is_paused THEN NEW.reason := NULL; END IF;
    RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_automation_controls_stamp ON public.automation_controls;
CREATE TRIGGER trg_automation_controls_stamp BEFORE INSERT OR UPDATE ON public.automation_controls
    FOR EACH ROW EXECUTE FUNCTION public.automation_controls_stamp();

-- ---------------------------------------------------------------------------
-- 5. Audit trail written by the server
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.log_user_action(
    p_module  text,
    p_action  text,
    p_entity  text DEFAULT NULL,
    p_outcome text DEFAULT 'success',
    p_message text DEFAULT NULL,
    p_ref     text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
    v_tenant uuid;
    v_name   text;
BEGIN
    IF auth.uid() IS NULL OR public.current_tenant_id() IS NULL THEN
        RAISE EXCEPTION 'not signed in to a tenant' USING ERRCODE = '42501';
    END IF;
    v_tenant := public.current_tenant_id()::uuid;
    SELECT COALESCE(NULLIF(u.raw_user_meta_data ->> 'full_name', ''), u.email)
      INTO v_name FROM auth.users u WHERE u.id = auth.uid();
    INSERT INTO public.audit_log (tenant_id, actor_user_id, actor_name, actor_role, module_key, action,
                                  entity_type, entity_id, entity_label, outcome, message)
    VALUES (v_tenant, auth.uid(), left(v_name, 200), left(public.current_app_role(), 40), left(p_module, 40),
            left(p_action, 200), NULL, left(p_ref, 200), left(p_entity, 500),
            CASE WHEN p_outcome IN ('success', 'warning', 'error') THEN p_outcome ELSE 'success' END,
            left(p_message, 2000));
END;
$$;
REVOKE ALL ON FUNCTION public.log_user_action(text, text, text, text, text, text) FROM PUBLIC, anon;

-- 0740's restrictive policy required user_role_assignments rows, which nothing
-- creates (roles come from the sign-in claims), so nobody could read the trail.
-- Read access is the role check from 0850 (audit_log_tenant_read).
DROP POLICY IF EXISTS audit_log_read_restricted ON public.audit_log;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.audit_log FROM authenticated, anon;
REVOKE ALL ON public.audit_log FROM anon;
GRANT EXECUTE ON FUNCTION public.log_user_action(text, text, text, text, text, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 6. Dead-letter retry (administrators)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.retry_outbox_message(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE n integer;
BEGIN
    IF NOT public.is_tenant_admin() THEN
        RAISE EXCEPTION 'only administrators can retry SAP postings' USING ERRCODE = '42501';
    END IF;
    UPDATE public.integration_outbox
       SET status = 'PENDING', attempts = 0, next_attempt_at = now(), locked_at = NULL, locked_by = NULL
     WHERE id = p_id
       AND tenant_id::text = public.current_tenant_id()
       AND status = 'DEAD_LETTER';
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n = 0 THEN
        RAISE EXCEPTION 'message not found or not in the dead-letter queue' USING ERRCODE = 'P0002';
    END IF;
    PERFORM public.log_user_action('sap', 'Outbox message re-queued', p_id::text, 'success', NULL, p_id::text);
END;
$$;
REVOKE ALL ON FUNCTION public.retry_outbox_message(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.retry_outbox_message(uuid) TO authenticated;

-- ---------------------------------------------------------------------------
-- 7. Closing failed SAP work (administrators)
--    Outbox postings with an unknown outcome are never retried automatically
--    (a second post would create a duplicate document): an administrator
--    checks SAP and records either the document that exists (COMPLETED) or
--    that it was not posted (CANCELLED). Failed requisitions in
--    dead_letter_queue are closed as handled manually or rejected.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.resolve_failed_posting(
    p_source   text,
    p_id       uuid,
    p_outcome  text,
    p_note     text,
    p_document text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE n integer;
BEGIN
    IF NOT public.is_tenant_admin() THEN
        RAISE EXCEPTION 'only administrators can close failed SAP work' USING ERRCODE = '42501';
    END IF;
    IF length(trim(coalesce(p_note, ''))) < 5 THEN
        RAISE EXCEPTION 'a note of at least 5 characters is required' USING ERRCODE = '22023';
    END IF;

    IF p_source = 'outbox' THEN
        IF p_outcome NOT IN ('COMPLETED', 'CANCELLED') THEN
            RAISE EXCEPTION 'outcome must be COMPLETED or CANCELLED' USING ERRCODE = '22023';
        END IF;
        IF p_outcome = 'COMPLETED' AND length(trim(coalesce(p_document, ''))) = 0 THEN
            RAISE EXCEPTION 'the SAP document number is required' USING ERRCODE = '22023';
        END IF;
        UPDATE public.integration_outbox
           SET status = p_outcome,
               external_document_id = CASE WHEN p_outcome = 'COMPLETED' THEN trim(p_document) ELSE external_document_id END,
               completed_at = now(),
               last_error_details = coalesce(last_error_details, '{}'::jsonb)
                   || jsonb_build_object('resolved_by', auth.uid(), 'resolved_at', now(), 'resolution_note', p_note)
         WHERE id = p_id
           AND tenant_id::text = public.current_tenant_id()
           AND status IN ('OUTCOME_UNKNOWN', 'DEAD_LETTER', 'MANUAL_REVIEW');
    ELSIF p_source = 'dlq' THEN
        IF p_outcome NOT IN ('resolved_manual', 'rejected') THEN
            RAISE EXCEPTION 'outcome must be resolved_manual or rejected' USING ERRCODE = '22023';
        END IF;
        UPDATE public.dead_letter_queue
           SET status = p_outcome, resolution_notes = p_note, resolved_at = now(), resolved_by = auth.uid()
         WHERE id = p_id
           AND tenant_id::text = public.current_tenant_id()
           AND status IN ('open', 'under_review');
    ELSE
        RAISE EXCEPTION 'source must be outbox or dlq' USING ERRCODE = '22023';
    END IF;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n = 0 THEN
        RAISE EXCEPTION 'item not found or already closed' USING ERRCODE = 'P0002';
    END IF;
    PERFORM public.log_user_action('sap', 'Failed SAP work closed', p_source || ' ' || p_id::text, 'success',
                                   p_outcome || ': ' || p_note || coalesce(' (document ' || p_document || ')', ''), p_id::text);
END;
$$;
REVOKE ALL ON FUNCTION public.resolve_failed_posting(text, uuid, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_failed_posting(text, uuid, text, text, text) TO authenticated;
