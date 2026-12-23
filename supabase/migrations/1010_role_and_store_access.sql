-- =============================================================================
-- Migration 1010: role and store limits
-- =============================================================================
-- Until now most rules only checked the tenant. This adds, on top of them:
--   * the auditor role cannot change anything;
--   * staff without network-wide access see and change only their own stores;
--   * stock batches are written by the server only;
--   * an operational case is approved or rejected only by the server.
-- RESTRICTIVE policies are ANDed with the existing ones, so nothing is widened.
-- The service role bypasses all of them.

-- Network-wide: administrators, or a role flagged can_view_all_stores.
CREATE OR REPLACE FUNCTION public.sees_all_stores()
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT public.is_tenant_admin()
        OR COALESCE((auth.jwt() -> 'app_metadata' -> 'live_retail_claims' -> 'global_perms' ->> 'view_all')::boolean, false);
$$;

CREATE OR REPLACE FUNCTION public.can_access_store(p_store uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT p_store IS NULL
        OR public.sees_all_stores()
        OR EXISTS (
            SELECT 1
              FROM jsonb_array_elements(COALESCE(auth.jwt() -> 'app_metadata' -> 'live_retail_claims' -> 'stores', '[]'::jsonb)) s
             WHERE s ->> 'store_id' = p_store::text);
$$;

-- For tables that name the store by SAP plant code (or by id as text).
CREATE OR REPLACE FUNCTION public.can_access_plant(p_plant text)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT p_plant IS NULL
        OR public.sees_all_stores()
        OR EXISTS (
            SELECT 1 FROM public.stores s
             WHERE s.tenant_id::text = public.current_tenant_id()
               AND (s.sap_plant_code = p_plant OR s.id::text = p_plant)
               AND public.can_access_store(s.id));
$$;

CREATE OR REPLACE FUNCTION public.is_read_only()
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT COALESCE(public.current_app_role() = 'auditor', false);
$$;

-- Server-written tables that had a tenant-wide write rule.
DROP POLICY IF EXISTS inventory_batches_tenant ON public.inventory_batches;
DROP POLICY IF EXISTS inventory_batches_tenant_read ON public.inventory_batches;
CREATE POLICY inventory_batches_tenant_read ON public.inventory_batches FOR SELECT TO authenticated
    USING (tenant_id::text = public.current_tenant_id());

-- Cases: the app assigns, counts and closes them; it never creates or deletes.
DROP POLICY IF EXISTS operational_cases_staff_write ON public.operational_cases;
DROP POLICY IF EXISTS operational_cases_staff_update ON public.operational_cases;
DROP POLICY IF EXISTS operational_cases_tenant_read ON public.operational_cases;
CREATE POLICY operational_cases_tenant_read ON public.operational_cases FOR SELECT TO authenticated
    USING (tenant_id::text = public.current_tenant_id());
CREATE POLICY operational_cases_staff_update ON public.operational_cases FOR UPDATE TO authenticated
    USING (tenant_id::text = public.current_tenant_id())
    WITH CHECK (tenant_id::text = public.current_tenant_id());

DO $$
DECLARE
    r record;
    v_read text;
    v_write text;
BEGIN
    FOR r IN SELECT * FROM (VALUES
        -- table, store test, who else may read it
        ('confidence_calibration_log', 'public.can_access_store(location_id)', NULL),
        ('context_local_events',       'public.can_access_store(store_id)', NULL),
        ('context_weather_daily',      'public.can_access_store(store_id)', NULL),
        ('demand_forecasts',           'public.can_access_store(store_id)', NULL),
        ('forecast_accuracy',          'public.can_access_store(store_id)', NULL),
        ('goods_receipts',             'public.can_access_store(store_id)', NULL),
        ('historical_daily_sales',     'public.can_access_store(store_id)', NULL),
        -- Managers need other stores' stock to choose a transfer source.
        ('inventory_batches',          'public.can_access_store(store_id)', 'public.is_planner()'),
        ('inventory_position',         'public.can_access_store(location_id)', 'public.is_planner()'),
        ('inventory_batch_consumptions', 'public.can_access_store(store_id)', NULL),
        ('inventory_batch_receipts',   'public.can_access_store(store_id)', NULL),
        ('inventory_events',           'public.can_access_store(location_id)', NULL),
        ('inventory_movements',        'public.can_access_plant(store_id::text)', NULL),
        ('inventory_reconciliations',  'public.can_access_store(location_id)', NULL),
        ('lead_time_actuals',          'public.can_access_store(store_id)', NULL),
        ('operational_cases',          'public.can_access_store(location_id)', NULL),
        ('physical_counts',            'public.can_access_store(store_id)', NULL),
        ('planning_job_state',         'public.can_access_store(store_id)', NULL),
        ('pos_configurations',         'public.can_access_store(store_id)', NULL),
        ('pos_transactions',           'public.can_access_store(store_id)', NULL),
        ('projection_comparison',      'public.can_access_store(location_id)', NULL),
        ('projection_queue',           'public.can_access_store(location_id)', NULL),
        ('promotional_calendar',       'public.can_access_store(store_id)', NULL),
        ('reconciliation_queue',       'public.can_access_store(location_id)', NULL),
        ('reorder_alerts',             'public.can_access_store(store_id)', NULL),
        ('reorder_config',             'public.can_access_store(store_id)', NULL),
        ('replay_audit_log',           'public.can_access_store(location_id)', NULL),
        ('retry_queue',                'public.can_access_plant(store_id::text)', NULL),
        ('sales_velocity',             'public.can_access_store(store_id)', NULL),
        ('sap_pos_posting_watermarks', 'public.can_access_store(store_id)', NULL),
        ('staged_prs',                 '(public.can_access_store(store_id) OR (source_store_id IS NOT NULL AND public.can_access_store(source_store_id)))', NULL),
        ('stock_baselines',            'public.can_access_store(store_id)', NULL),
        ('sto_transfers',              '(public.can_access_store(source_store_id) OR public.can_access_store(requesting_store_id))', NULL),
        ('unknown_barcodes',           'public.can_access_store(store_id)', NULL),
        ('weather_cache',              'public.can_access_store(store_id)', NULL),
        ('workflow_tasks',             'public.can_access_store(location_id)', NULL),
        ('store_tasks',                'public.can_access_plant(plant_code::text)', NULL),
        ('store_task_checklist',       'EXISTS (SELECT 1 FROM public.store_tasks t WHERE t.id = task_id)', NULL),
        ('store_messages',             'public.can_access_plant(plant_code::text)', NULL),
        ('storage_bins',               'public.can_access_plant(plant_code::text)', NULL),
        ('sku_location_map',           'public.can_access_plant(plant_code::text)', NULL),
        ('bin_movements',              'public.can_access_plant(plant_code::text)', NULL)
    ) AS t(tbl, store_test, also_read)
    LOOP
        IF to_regclass('public.' || r.tbl) IS NULL THEN CONTINUE; END IF;
        v_read := CASE WHEN r.also_read IS NULL THEN r.store_test ELSE r.store_test || ' OR ' || r.also_read END;
        v_write := 'NOT public.is_read_only() AND ' || r.store_test;
        EXECUTE format('DROP POLICY IF EXISTS store_read ON public.%I', r.tbl);
        EXECUTE format('DROP POLICY IF EXISTS store_insert ON public.%I', r.tbl);
        EXECUTE format('DROP POLICY IF EXISTS store_update ON public.%I', r.tbl);
        EXECUTE format('DROP POLICY IF EXISTS store_delete ON public.%I', r.tbl);
        EXECUTE format('CREATE POLICY store_read ON public.%I AS RESTRICTIVE FOR SELECT TO authenticated USING (%s)', r.tbl, v_read);
        EXECUTE format('CREATE POLICY store_insert ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (%s)', r.tbl, v_write);
        EXECUTE format('CREATE POLICY store_update ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated USING (%s) WITH CHECK (%s)', r.tbl, v_write, v_write);
        EXECUTE format('CREATE POLICY store_delete ON public.%I AS RESTRICTIVE FOR DELETE TO authenticated USING (%s)', r.tbl, v_write);
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Triggers: these also apply inside SECURITY DEFINER functions, which bypass
-- the policies above. auth.uid() is NULL for the service role.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_case_status()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF auth.uid() IS NULL OR NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
    IF NEW.status IN ('APPROVED', 'REJECTED') THEN
        RAISE EXCEPTION 'approve or reject a case through the approval action' USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'CANCELLED' AND NOT public.is_planner() THEN
        RAISE EXCEPTION 'your role cannot cancel a case' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_case_status ON public.operational_cases;
CREATE TRIGGER trg_guard_case_status BEFORE UPDATE ON public.operational_cases
    FOR EACH ROW EXECUTE FUNCTION public.guard_case_status();

-- mark_raised_in_sap(): only for a store the caller has.
CREATE OR REPLACE FUNCTION public.guard_requisition_store()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF auth.uid() IS NOT NULL AND NOT public.can_access_store(OLD.store_id) THEN
        RAISE EXCEPTION 'this requisition belongs to a store you do not have access to' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_requisition_store ON public.staged_prs;
CREATE TRIGGER trg_guard_requisition_store BEFORE UPDATE ON public.staged_prs
    FOR EACH ROW EXECUTE FUNCTION public.guard_requisition_store();

-- enqueue_count_difference(): only for a case in a store the caller has.
CREATE OR REPLACE FUNCTION public.guard_count_posting_store()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF auth.uid() IS NOT NULL AND NEW.operation_type = 'POST_PHYSICAL_INVENTORY_DIFF'
       AND NOT public.can_access_store((NEW.payload ->> 'store_id')::uuid) THEN
        RAISE EXCEPTION 'this count belongs to a store you do not have access to' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_count_posting_store ON public.integration_outbox;
CREATE TRIGGER trg_guard_count_posting_store BEFORE INSERT ON public.integration_outbox
    FOR EACH ROW EXECUTE FUNCTION public.guard_count_posting_store();
