-- 0850_rls_for_live_screens.sql
--
-- Row-level security that the live screens can actually use.
--
-- 1. 28 tables were isolated with current_setting('app.current_tenant'), which
--    PostgREST never sets: every signed-in user saw no rows (master data,
--    tasks, messages, bins, roles, audit). They now use the same JWT tenant as
--    every other table, split by what the client may do:
--      * operational tables (tasks, messages, bins): read and write in tenant;
--      * master data, roles and POS configuration: read in tenant, write by an
--        administrator only;
--      * logs and POS feeds: read only.
-- 2. Legacy tables without a tenant column were readable by any signed-in user
--    of any tenant (USING (true)). None is read by the client: they become
--    service-only. `tenants` is limited to the caller's own tenant.
-- 3. Approvals: staged_prs and reorder_alerts were writable by any user in the
--    tenant, which bypassed the role checks in procurement-actions. Clients now
--    read them only; every change goes through the Edge Functions.
-- 4. POS configuration secrets (webhook secret, API key/secret) are no longer
--    selectable by clients at all.
--
-- Idempotent.

-- ---------------------------------------------------------------------------
-- Role of the caller, from server-controlled app_metadata only.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.current_app_role()
RETURNS text
LANGUAGE sql
STABLE
AS $$
    SELECT COALESCE(
        auth.jwt() -> 'app_metadata' -> 'live_retail_claims' ->> 'role',
        auth.jwt() -> 'app_metadata' ->> 'role'
    );
$$;

CREATE OR REPLACE FUNCTION public.is_tenant_admin()
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
    SELECT COALESCE(public.current_app_role() IN ('system_admin', 'tenant_admin', 'admin', 'integration_admin'), false);
$$;

-- ---------------------------------------------------------------------------
-- 1. Replace app.current_tenant policies
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    p record;
    t text;
    -- Staff read and write within their tenant.
    operational text[] := ARRAY['store_tasks', 'store_messages', 'storage_bins', 'sku_location_map', 'bin_movements', 'unknown_barcodes'];
    -- Everyone in the tenant reads; administrators write.
    master text[] := ARRAY['company_codes', 'distribution_channels', 'sales_organizations', 'sales_org_channels',
                           'purchase_organizations', 'buyers', 'warehouses', 'storage_locations', 'store_org_assignments',
                           'merchandise_categories', 'app_roles', 'role_module_permissions', 'user_role_assignments',
                           'barcode_aliases', 'pos_configurations'];
    -- Read only for clients.
    readonly text[] := ARRAY['pos_transactions', 'pos_rejected_transactions', 'forecast_accuracy', 'transaction_log'];
BEGIN
    FOR p IN
        SELECT tablename, policyname FROM pg_policies
        WHERE schemaname = 'public'
          AND (COALESCE(qual, '') ILIKE '%app.current_tenant%' OR COALESCE(with_check, '') ILIKE '%app.current_tenant%')
    LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', p.policyname, p.tablename);
    END LOOP;

    FOREACH t IN ARRAY operational LOOP
        IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_rw', t);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR ALL TO authenticated '
            'USING (tenant_id::text = public.current_tenant_id()) '
            'WITH CHECK (tenant_id::text = public.current_tenant_id())', t || '_tenant_rw', t);
    END LOOP;

    FOREACH t IN ARRAY master LOOP
        IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_read', t);
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_admin_write', t);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated '
            'USING (tenant_id::text = public.current_tenant_id())', t || '_tenant_read', t);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR ALL TO authenticated '
            'USING (tenant_id::text = public.current_tenant_id() AND public.is_tenant_admin()) '
            'WITH CHECK (tenant_id::text = public.current_tenant_id() AND public.is_tenant_admin())', t || '_admin_write', t);
    END LOOP;

    FOREACH t IN ARRAY readonly LOOP
        IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_read', t);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated '
            'USING (tenant_id::text = public.current_tenant_id())', t || '_tenant_read', t);
    END LOOP;
END $$;

-- Audit log: managers and administrators read their tenant's trail; writes come
-- from the server only.
DROP POLICY IF EXISTS audit_log_tenant_read ON public.audit_log;
CREATE POLICY audit_log_tenant_read ON public.audit_log FOR SELECT TO authenticated
    USING (tenant_id::text = public.current_tenant_id()
           AND public.current_app_role() IN ('store_manager', 'district_manager', 'regional_manager',
                                             'system_admin', 'tenant_admin', 'admin', 'integration_admin'));

-- Child tables follow their parent's tenant.
DROP POLICY IF EXISTS store_task_checklist_tenant_rw ON public.store_task_checklist;
CREATE POLICY store_task_checklist_tenant_rw ON public.store_task_checklist FOR ALL TO authenticated
    USING (EXISTS (SELECT 1 FROM public.store_tasks t WHERE t.id = store_task_checklist.task_id
                   AND t.tenant_id::text = public.current_tenant_id()))
    WITH CHECK (EXISTS (SELECT 1 FROM public.store_tasks t WHERE t.id = store_task_checklist.task_id
                        AND t.tenant_id::text = public.current_tenant_id()));

DROP POLICY IF EXISTS store_message_receipts_tenant_rw ON public.store_message_receipts;
CREATE POLICY store_message_receipts_tenant_rw ON public.store_message_receipts FOR ALL TO authenticated
    USING (EXISTS (SELECT 1 FROM public.store_messages m WHERE m.id = store_message_receipts.message_id
                   AND m.tenant_id::text = public.current_tenant_id()))
    WITH CHECK (EXISTS (SELECT 1 FROM public.store_messages m WHERE m.id = store_message_receipts.message_id
                        AND m.tenant_id::text = public.current_tenant_id()));

-- ---------------------------------------------------------------------------
-- 2. Cross-tenant reads
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['erp_open_inbound_orders', 'erp_requisition_batches', 'erp_staged_requisitions',
                             'erp_omnichannel_reservations', 'buffered_scraps', 'sap_retail_promotions',
                             'pos_sales_events', 'execution_batch_items', 'inventory_movements',
                             'pending_replenishments', 'erp_purchase_info_records', 'live_inventory_ledger',
                             'erp_plants', 'projection_applied_events'] LOOP
        IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_authenticated_read', t);
    END LOOP;
END $$;

DROP POLICY IF EXISTS tenants_authenticated_read ON public.tenants;
DROP POLICY IF EXISTS tenants_own_read ON public.tenants;
CREATE POLICY tenants_own_read ON public.tenants FOR SELECT TO authenticated
    USING (id::text = public.current_tenant_id());

-- Batch lines are visible through their batch's tenant.
DROP POLICY IF EXISTS execution_batch_items_tenant_read ON public.execution_batch_items;
CREATE POLICY execution_batch_items_tenant_read ON public.execution_batch_items FOR SELECT TO authenticated
    USING (EXISTS (SELECT 1 FROM public.execution_batches b WHERE b.id = execution_batch_items.batch_id
                   AND b.tenant_id::text = public.current_tenant_id()));

-- ---------------------------------------------------------------------------
-- 3. Approvals only through Edge Functions
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['staged_prs', 'reorder_alerts', 'execution_batches'] LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_isolation', t);
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_tenant_read', t);
        EXECUTE format(
            'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated '
            'USING (tenant_id::text = public.current_tenant_id())', t || '_tenant_read', t);
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 4. POS secrets are never selectable by clients
-- ---------------------------------------------------------------------------
REVOKE SELECT ON public.pos_configurations FROM authenticated, anon;
DO $$
DECLARE
    cols text;
BEGIN
    SELECT string_agg(quote_ident(column_name), ', ')
      INTO cols
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'pos_configurations'
       AND column_name NOT IN ('webhook_secret', 'api_key', 'api_secret', 'access_token', 'refresh_token', 'credentials', 'oauth_token');
    EXECUTE format('GRANT SELECT (%s) ON public.pos_configurations TO authenticated', cols);
END $$;

-- ---------------------------------------------------------------------------
-- 5. Physical counts: the generic FOR ALL tenant policy let any user edit or
--    delete anyone's count; 0840's select/insert policies are the only ones.
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS physical_counts_tenant_isolation ON public.physical_counts;

-- ---------------------------------------------------------------------------
-- 6. A recorded count reaches a manager
--
--    Cycle counts from the daily count list were stored and then nothing
--    happened. Now, on insert:
--      * the expected quantity is SmartStock's own position at that moment
--        (the client's figure is not trusted);
--      * the position records when it was last counted (feeds confidence);
--      * a difference opens, or updates, an INVENTORY_UNCERTAINTY case
--        AWAITING_APPROVAL with the signed difference, which the Actions
--        inbox shows and count-approval-handler applies. Stock never changes
--        without that approval.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.physical_count_expected()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_expected numeric;
BEGIN
    SELECT estimated_on_hand INTO v_expected
      FROM inventory_position
     WHERE tenant_id = NEW.tenant_id AND location_id = NEW.store_id AND material_id = NEW.material_id;
    NEW.system_qty := COALESCE(v_expected, 0);
    NEW.counted_at := COALESCE(NEW.counted_at, now());
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.physical_count_to_case()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_delta numeric := NEW.physical_qty - NEW.system_qty;
    v_case uuid;
    v_sku text;
    v_price numeric;
    v_action jsonb;
BEGIN
    UPDATE inventory_position
       SET last_physical_count_qty = NEW.physical_qty,
           last_physical_count_at  = NEW.counted_at
     WHERE tenant_id = NEW.tenant_id AND location_id = NEW.store_id AND material_id = NEW.material_id;

    IF v_delta = 0 THEN
        RETURN NEW;
    END IF;

    SELECT sku, standard_price INTO v_sku, v_price FROM material_master WHERE id = NEW.material_id;
    v_action := jsonb_build_object(
        'action', 'APPROVE_COUNT_ADJUSTMENT',
        'reason', format('Cycle count found %s; SmartStock expected %s. Approve to adjust by %s%s.',
                         trim_scale(NEW.physical_qty), trim_scale(NEW.system_qty),
                         CASE WHEN v_delta > 0 THEN '+' ELSE '' END, trim_scale(v_delta)),
        'counted_qty', NEW.physical_qty,
        'expected_at_count', NEW.system_qty,
        'variance_delta', v_delta,
        'physical_count_id', NEW.id,
        'counted_by', NEW.counted_by);

    SELECT id INTO v_case
      FROM operational_cases
     WHERE tenant_id = NEW.tenant_id AND location_id = NEW.store_id AND material_id = NEW.material_id
       AND case_type = 'INVENTORY_UNCERTAINTY'
       AND status IN ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_APPROVAL')
     ORDER BY detected_at DESC
     LIMIT 1;

    IF v_case IS NOT NULL THEN
        UPDATE operational_cases
           SET status = 'AWAITING_APPROVAL',
               recommended_action = COALESCE(recommended_action, '{}'::jsonb) || v_action,
               financial_exposure = CASE WHEN v_price IS NULL THEN NULL ELSE abs(v_delta) * v_price END,
               updated_at = now()
         WHERE id = v_case;
    ELSE
        INSERT INTO operational_cases (tenant_id, case_type, severity, status, location_id, material_id, sku,
                                       financial_exposure, detected_at, due_at, assigned_role, recommended_action)
        VALUES (NEW.tenant_id, 'INVENTORY_UNCERTAINTY',
                CASE WHEN NEW.system_qty <> 0 AND abs(v_delta) / abs(NEW.system_qty) >= 0.2 THEN 'HIGH' ELSE 'MEDIUM' END,
                'AWAITING_APPROVAL', NEW.store_id, NEW.material_id, v_sku,
                CASE WHEN v_price IS NULL THEN NULL ELSE abs(v_delta) * v_price END,
                now(), now() + interval '24 hours', 'store_manager', v_action);
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_physical_count_expected ON public.physical_counts;
CREATE TRIGGER trg_physical_count_expected
    BEFORE INSERT ON public.physical_counts
    FOR EACH ROW EXECUTE FUNCTION public.physical_count_expected();

DROP TRIGGER IF EXISTS trg_physical_count_to_case ON public.physical_counts;
CREATE TRIGGER trg_physical_count_to_case
    AFTER INSERT ON public.physical_counts
    FOR EACH ROW EXECUTE FUNCTION public.physical_count_to_case();

-- ---------------------------------------------------------------------------
-- 7. forecast_accuracy: bring the table to the shape its writers use
--
--    0243 created forecast_accuracy first, so 0780's CREATE TABLE IF NOT
--    EXISTS never ran: evaluation_date, model_version, wape, coverage, status
--    and the backtest columns were missing, and every upsert from
--    demand-forecast and forecast-evaluation failed. The reorder engine
--    therefore never saw a measured forecast.
-- ---------------------------------------------------------------------------
ALTER TABLE public.forecast_accuracy
    ADD COLUMN IF NOT EXISTS evaluation_date DATE,
    ADD COLUMN IF NOT EXISTS model_version TEXT,
    ADD COLUMN IF NOT EXISTS sample_days INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS wape DECIMAL(8,4),
    ADD COLUMN IF NOT EXISTS p50_coverage DECIMAL(5,4),
    ADD COLUMN IF NOT EXISTS p90_coverage DECIMAL(5,4),
    ADD COLUMN IF NOT EXISTS backtest_wape DECIMAL(8,4),
    ADD COLUMN IF NOT EXISTS backtest_bias DECIMAL(8,4),
    ADD COLUMN IF NOT EXISTS backtest_p90_coverage DECIMAL(5,4),
    ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'PENDING',
    ADD COLUMN IF NOT EXISTS note TEXT,
    ADD COLUMN IF NOT EXISTS measured_at TIMESTAMPTZ;

-- The 0243 row shape (one row per forecast date) is no longer written.
ALTER TABLE public.forecast_accuracy ALTER COLUMN forecast_date DROP NOT NULL;
-- Bias is a ratio with four decimals, not a two-decimal percentage.
ALTER TABLE public.forecast_accuracy ALTER COLUMN bias TYPE DECIMAL(8,4);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'forecast_accuracy_status_check') THEN
        ALTER TABLE public.forecast_accuracy ADD CONSTRAINT forecast_accuracy_status_check
            CHECK (status IN ('PENDING', 'MEASURED', 'DRIFT', 'INSUFFICIENT_DATA'));
    END IF;
END $$;

-- Target of the writers' ON CONFLICT (tenant, store, material, date, model).
CREATE UNIQUE INDEX IF NOT EXISTS uq_forecast_accuracy_eval
    ON public.forecast_accuracy(tenant_id, store_id, material_id, evaluation_date, model_version);
CREATE INDEX IF NOT EXISTS idx_forecast_accuracy_eval_lookup
    ON public.forecast_accuracy(tenant_id, store_id, material_id, evaluation_date DESC);
CREATE INDEX IF NOT EXISTS idx_forecast_accuracy_drift_status
    ON public.forecast_accuracy(tenant_id, status) WHERE status = 'DRIFT';

-- ---------------------------------------------------------------------------
-- 8. Team directory
--
--    Names of colleagues live only in auth.users, which clients cannot read.
--    Tasks, messages and the user screen need them. This returns the users of
--    the caller's own tenant (tenant from server-controlled app_metadata), and
--    nothing for a caller without a tenant.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.tenant_directory()
RETURNS TABLE (user_id uuid, display_name text, email text, role text, store_ids jsonb, created_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
    SELECT u.id,
           COALESCE(NULLIF(u.raw_user_meta_data ->> 'full_name', ''), NULLIF(u.raw_user_meta_data ->> 'name', ''), split_part(u.email, '@', 1)),
           u.email::text,
           COALESCE(u.raw_app_meta_data -> 'live_retail_claims' ->> 'role', u.raw_app_meta_data ->> 'role'),
           COALESCE((SELECT jsonb_agg(s -> 'store_id') FROM jsonb_array_elements(u.raw_app_meta_data -> 'live_retail_claims' -> 'stores') s), '[]'::jsonb),
           u.created_at
      FROM auth.users u
     WHERE public.current_tenant_id() IS NOT NULL
       AND COALESCE(u.raw_app_meta_data -> 'live_retail_claims' ->> 'tenant_id', u.raw_app_meta_data ->> 'tenant_id') = public.current_tenant_id()
     ORDER BY 2;
$$;

REVOKE ALL ON FUNCTION public.tenant_directory() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tenant_directory() TO authenticated;

-- ---------------------------------------------------------------------------
-- 9. Recurring store tasks
--
--    A task with recurrence 'daily' or 'weekly' is a template: it is its own
--    first occurrence, and a copy (with a fresh checklist) is created for each
--    later day it applies to (weekly: same weekday). Copies are 'once' and
--    point at the template through template_id. Runs nightly for all tenants,
--    and on demand for the caller's tenant when the task list opens.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._spawn_recurring_store_tasks(p_tenant uuid, p_date date)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    t record;
    v_new uuid;
    v_count integer := 0;
BEGIN
    FOR t IN
        SELECT * FROM store_tasks
         WHERE template_id IS NULL
           AND recurrence IN ('daily', 'weekly')
           AND status <> 'cancelled'
           AND task_date < p_date
           AND (p_tenant IS NULL OR tenant_id = p_tenant)
           AND (recurrence = 'daily' OR extract(dow FROM task_date) = extract(dow FROM p_date))
           AND NOT EXISTS (SELECT 1 FROM store_tasks c WHERE c.template_id = store_tasks.id AND c.task_date = p_date)
    LOOP
        INSERT INTO store_tasks (tenant_id, plant_code, title, task_type, priority, status, recurrence, task_date,
                                 due_time, location, sku, assignee_id, created_by, created_source, template_id)
        VALUES (t.tenant_id, t.plant_code, t.title, t.task_type, t.priority, 'open', 'once', p_date,
                t.due_time, t.location, t.sku, t.assignee_id, t.created_by, 'recurrence', t.id)
        RETURNING id INTO v_new;
        INSERT INTO store_task_checklist (task_id, position, text, is_done)
        SELECT v_new, position, text, false FROM store_task_checklist WHERE task_id = t.id;
        v_count := v_count + 1;
    END LOOP;
    RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION public._spawn_recurring_store_tasks(uuid, date) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.spawn_my_recurring_store_tasks()
RETURNS integer
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT CASE WHEN public.current_tenant_id() IS NULL THEN 0
                ELSE public._spawn_recurring_store_tasks(public.current_tenant_id()::uuid, current_date) END;
$$;
REVOKE ALL ON FUNCTION public.spawn_my_recurring_store_tasks() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.spawn_my_recurring_store_tasks() TO authenticated;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
        PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'smartstock-recurring-store-tasks';
        PERFORM cron.schedule('smartstock-recurring-store-tasks', '5 0 * * *',
                              'select public._spawn_recurring_store_tasks(null, current_date)');
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 10. Back-room moves are recorded atomically
--
--    Moving stock between shelf and bin changes sku_location_map and writes a
--    bin_movements row in one transaction, so the two never disagree. Runs as
--    the caller (row-level security applies). Shelf/bin quantities are the
--    store's location split of the stock; they do not change the stock total.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_bin_movement(
    p_plant text, p_sku text, p_type text, p_qty numeric, p_to_bin text DEFAULT NULL, p_task_id uuid DEFAULT NULL)
RETURNS public.sku_location_map
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
    m public.sku_location_map;
    v_tenant uuid := public.current_tenant_id()::uuid;
BEGIN
    IF v_tenant IS NULL THEN RAISE EXCEPTION 'No tenant for this user'; END IF;
    SELECT * INTO m FROM sku_location_map WHERE tenant_id = v_tenant AND plant_code = p_plant AND sku = p_sku FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'No shelf/bin mapping for % at plant %', p_sku, p_plant; END IF;

    IF p_type = 'to_shelf' THEN
        IF p_qty <= 0 OR p_qty > m.backstore_qty THEN RAISE EXCEPTION 'Bin % holds %; cannot move %', m.bin_code, m.backstore_qty, p_qty; END IF;
        IF m.shelf_qty + p_qty > m.shelf_capacity THEN RAISE EXCEPTION 'Shelf holds at most %; it has %', m.shelf_capacity, m.shelf_qty; END IF;
        UPDATE sku_location_map SET shelf_qty = shelf_qty + p_qty, backstore_qty = backstore_qty - p_qty, updated_at = now()
         WHERE tenant_id = v_tenant AND plant_code = p_plant AND sku = p_sku RETURNING * INTO m;
        INSERT INTO bin_movements (tenant_id, plant_code, sku, movement_type, from_location, to_location, quantity, uom, task_id, performed_by)
        VALUES (v_tenant, p_plant, p_sku, 'to_shelf', m.bin_code, m.shelf_location, p_qty, m.uom, p_task_id, auth.uid());
    ELSIF p_type = 'to_backstore' THEN
        IF p_qty <= 0 OR p_qty > m.shelf_qty THEN RAISE EXCEPTION 'Shelf holds %; cannot move %', m.shelf_qty, p_qty; END IF;
        UPDATE sku_location_map SET shelf_qty = shelf_qty - p_qty, backstore_qty = backstore_qty + p_qty, updated_at = now()
         WHERE tenant_id = v_tenant AND plant_code = p_plant AND sku = p_sku RETURNING * INTO m;
        INSERT INTO bin_movements (tenant_id, plant_code, sku, movement_type, from_location, to_location, quantity, uom, task_id, performed_by)
        VALUES (v_tenant, p_plant, p_sku, 'to_backstore', m.shelf_location, m.bin_code, p_qty, m.uom, p_task_id, auth.uid());
    ELSIF p_type = 'bin_to_bin' THEN
        IF p_to_bin IS NULL OR p_to_bin = m.bin_code THEN RAISE EXCEPTION 'Choose a different bin'; END IF;
        IF NOT EXISTS (SELECT 1 FROM storage_bins WHERE tenant_id = v_tenant AND plant_code = p_plant AND bin_code = p_to_bin AND NOT is_blocked) THEN
            RAISE EXCEPTION 'Bin % does not exist or is blocked', p_to_bin;
        END IF;
        INSERT INTO bin_movements (tenant_id, plant_code, sku, movement_type, from_location, to_location, quantity, uom, task_id, performed_by)
        SELECT v_tenant, p_plant, p_sku, 'bin_to_bin', m.bin_code, p_to_bin, m.backstore_qty, m.uom, p_task_id, auth.uid()
         WHERE m.backstore_qty > 0;
        UPDATE sku_location_map SET bin_code = p_to_bin, updated_at = now()
         WHERE tenant_id = v_tenant AND plant_code = p_plant AND sku = p_sku RETURNING * INTO m;
    ELSE
        RAISE EXCEPTION 'Unknown movement type %', p_type;
    END IF;
    RETURN m;
END;
$$;
REVOKE ALL ON FUNCTION public.record_bin_movement(text, text, text, numeric, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_bin_movement(text, text, text, numeric, text, uuid) TO authenticated;
