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
