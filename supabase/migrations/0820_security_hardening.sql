-- 0820_security_hardening.sql
--
-- Closes the data-access holes found in the demo-readiness review:
--
--   1. Tenant isolation trusted `user_metadata`, which any signed-in user can
--      change for themselves (supabase.auth.updateUser({ data: {...} })). A
--      user could therefore move into another tenant. Tenant now comes only
--      from server-controlled claims (`app_metadata`, or a top-level claim set
--      by a custom access-token hook).
--   2. Many tables had policies of `USING (true)` for every role, including
--      `anon`. Anyone holding the public (publishable) key could read and
--      change them — among them `erp_configurations`, which holds the SAP
--      connection settings.
--   3. About 25 public tables had row-level security switched off entirely.
--   4. Two views were granted to `anon`.
--
-- After this migration every table in `public` has RLS on, the service role
-- (Edge Functions) keeps full access, and signed-in users see only rows of
-- their own tenant. Tables with no tenant column are read-only for signed-in
-- users. Policies that were already tenant-scoped are left untouched.
--
-- OPERATIONAL NOTE: users must have `app_metadata.tenant_id` (or
-- `app_metadata.live_retail_claims.tenant_id`) set by an admin or by the
-- `auth-store-claims` function. Step 5 backfills it for existing users.

-- ---------------------------------------------------------------------------
-- 1. Single source of truth for the caller's tenant
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.current_tenant_id()
RETURNS text
LANGUAGE sql
STABLE
AS $$
    SELECT COALESCE(
        auth.jwt() ->> 'tenant_id',
        auth.jwt() -> 'app_metadata' -> 'live_retail_claims' ->> 'tenant_id',
        auth.jwt() -> 'app_metadata' ->> 'tenant_id'
    );
$$;

COMMENT ON FUNCTION public.current_tenant_id() IS
    'Tenant of the calling user, from server-controlled JWT claims only. Never reads user_metadata.';

-- ---------------------------------------------------------------------------
-- 2. Drop policies that trust user_metadata or allow everything
--    (service_role-only policies are kept)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    p record;
BEGIN
    FOR p IN
        SELECT schemaname, tablename, policyname
        FROM pg_policies
        WHERE schemaname = 'public'
          AND NOT (roles = ARRAY['service_role']::name[])
          AND (
                COALESCE(qual, '') ILIKE '%user_metadata%'
             OR COALESCE(with_check, '') ILIKE '%user_metadata%'
             OR btrim(COALESCE(qual, '')) = 'true'
             OR (cmd <> 'INSERT' AND btrim(COALESCE(with_check, '')) = 'true' AND qual IS NULL)
          )
          -- Anonymous performance telemetry inserts are intentionally allowed.
          AND NOT (tablename = 'app_performance_metrics' AND cmd = 'INSERT')
    LOOP
        EXECUTE format('DROP POLICY %I ON %I.%I', p.policyname, p.schemaname, p.tablename);
        RAISE NOTICE 'Dropped permissive policy %.% (%)', p.tablename, p.policyname, p.schemaname;
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 3. RLS on every public table; service role full access; tenant-scoped
--    access for signed-in users where no scoped policy remains
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    t record;
    has_tenant boolean;
    has_user_policy boolean;
BEGIN
    FOR t IN
        SELECT c.relname AS tablename
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p')
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);

        IF NOT EXISTS (
            SELECT 1 FROM pg_policies
            WHERE schemaname = 'public' AND tablename = t.tablename
              AND roles = ARRAY['service_role']::name[]
        ) THEN
            EXECUTE format(
                'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
                t.tablename || '_service_role', t.tablename);
        END IF;

        SELECT EXISTS (
            SELECT 1 FROM pg_policies
            WHERE schemaname = 'public' AND tablename = t.tablename
              AND NOT (roles = ARRAY['service_role']::name[])
              AND cmd <> 'INSERT'
        ) INTO has_user_policy;

        IF has_user_policy THEN
            CONTINUE;  -- already has a scoped policy we did not drop
        END IF;

        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = t.tablename
              AND column_name = 'tenant_id'
        ) INTO has_tenant;

        IF has_tenant THEN
            EXECUTE format(
                'CREATE POLICY %I ON public.%I FOR ALL TO authenticated '
                'USING (tenant_id::text = public.current_tenant_id()) '
                'WITH CHECK (tenant_id::text = public.current_tenant_id())',
                t.tablename || '_tenant_isolation', t.tablename);
        ELSE
            EXECUTE format(
                'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (true)',
                t.tablename || '_authenticated_read', t.tablename);
        END IF;
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 4. No anonymous access to inventory views
-- ---------------------------------------------------------------------------
DO $$
BEGIN
    IF to_regclass('public.v_sku_velocity_metrics') IS NOT NULL THEN
        REVOKE ALL ON public.v_sku_velocity_metrics FROM anon;
    END IF;
    IF to_regclass('public.v_replenishment_alerts') IS NOT NULL THEN
        REVOKE ALL ON public.v_replenishment_alerts FROM anon;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 5. One-time backfill: move existing users' tenant into app_metadata.
--    Roles are copied only when they are not admin roles; admin roles must be
--    granted explicitly (see docs/DEMO_READINESS.md, "Provisioning users").
-- ---------------------------------------------------------------------------
UPDATE auth.users
SET raw_app_meta_data = COALESCE(raw_app_meta_data, '{}'::jsonb)
    || jsonb_build_object('tenant_id', raw_user_meta_data ->> 'tenant_id')
WHERE raw_user_meta_data ? 'tenant_id'
  AND NOT (COALESCE(raw_app_meta_data, '{}'::jsonb) ? 'tenant_id');

UPDATE auth.users
SET raw_app_meta_data = COALESCE(raw_app_meta_data, '{}'::jsonb)
    || jsonb_build_object('role', raw_user_meta_data ->> 'role')
WHERE raw_user_meta_data ? 'role'
  AND NOT (COALESCE(raw_app_meta_data, '{}'::jsonb) ? 'role')
  AND (raw_user_meta_data ->> 'role') NOT IN
      ('admin', 'system_admin', 'tenant_admin', 'integration_admin');

-- ---------------------------------------------------------------------------
-- 6. Report anything that still trusts user_metadata (should be empty)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    remaining int;
BEGIN
    SELECT count(*) INTO remaining
    FROM pg_policies
    WHERE COALESCE(qual, '') ILIKE '%user_metadata%'
       OR COALESCE(with_check, '') ILIKE '%user_metadata%';
    IF remaining > 0 THEN
        RAISE WARNING '% policies outside public still reference user_metadata', remaining;
    END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 7. Privileged (SECURITY DEFINER) functions
--
-- These ran as the table owner and so ignored RLS, with no tenant check of
-- their own, and PostgreSQL grants EXECUTE to PUBLIC by default: an anonymous
-- caller could delete or approve any tenant's staged requisitions.
--   * Business functions now run as the caller (SECURITY INVOKER), so the
--     tenant policies above apply to them.
--   * The SAP posting reconciler is for Edge Functions (service role) only.
--   * Nothing is executable by anon.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    f record;
BEGIN
    FOR f IN
        SELECT p.oid::regprocedure AS sig, p.proname
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prosecdef
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', f.sig);

        IF f.proname IN ('queue_replenishment_order', 'get_validated_recommendations',
                         'approve_staged_requisitions', 'fn_delete_staged_item',
                         'fn_modify_staged_quantity') THEN
            EXECUTE format('ALTER FUNCTION %s SECURITY INVOKER', f.sig);
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', f.sig);
        ELSIF f.proname = 'reconcile_sap_batch_sync' THEN
            EXECUTE format('REVOKE ALL ON FUNCTION %s FROM authenticated', f.sig);
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.sig);
        ELSE
            -- has_module_access (RLS helper), apply_erp_config_profile (own checks)
            EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', f.sig);
        END IF;
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 8. apply_erp_config_profile: tenant from trusted claims only, and only
--    admins may activate a SAP connection profile.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_erp_config_profile(
    p_profile_id UUID,
    p_activate BOOLEAN DEFAULT FALSE,
    p_confirmation TEXT DEFAULT NULL,
    p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_tenant TEXT;
    v_profile erp_config_profiles%ROWTYPE;
    v_run erp_discovery_runs%ROWTYPE;
BEGIN
    v_tenant := COALESCE(public.current_tenant_id(), '');

    SELECT * INTO v_profile FROM erp_config_profiles
        WHERE id = p_profile_id AND tenant_id::text = v_tenant;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Configuration profile not found for this tenant';
    END IF;

    IF v_profile.status = 'active' AND NOT p_activate THEN
        RETURN jsonb_build_object('status', 'noop', 'reason', 'profile already active');
    END IF;

    IF p_activate THEN
        IF auth.role() <> 'service_role' AND COALESCE(
               auth.jwt() -> 'app_metadata' -> 'live_retail_claims' ->> 'role',
               auth.jwt() -> 'app_metadata' ->> 'role', '')
           NOT IN ('admin', 'system_admin', 'tenant_admin', 'integration_admin') THEN
            RAISE EXCEPTION 'Only an integration/system admin may activate a SAP connection profile';
        END IF;

        IF p_confirmation IS NULL OR length(trim(p_confirmation)) < 10 THEN
            RAISE EXCEPTION 'Activation requires an explicit written confirmation (at least 10 characters)';
        END IF;

        SELECT * INTO v_run FROM erp_discovery_runs
            WHERE run_id = v_profile.source_run_id AND tenant_id::text = v_tenant;
        IF FOUND AND v_run.verdict = 'BLOCKED' THEN
            RAISE EXCEPTION 'Cannot activate a profile whose discovery verdict is BLOCKED';
        END IF;

        IF v_profile.erp_config_id IS NOT NULL THEN
            UPDATE erp_configurations c SET
                base_url = COALESCE(v_profile.snapshot ->> 'base_url', c.base_url),
                auth_config = COALESCE(v_profile.snapshot -> 'auth_config', c.auth_config),
                company_code = COALESCE(v_profile.snapshot ->> 'company_code', c.company_code),
                purchasing_org = COALESCE(v_profile.snapshot ->> 'purchasing_org', c.purchasing_org),
                purchasing_group = COALESCE(v_profile.snapshot ->> 'purchasing_group', c.purchasing_group),
                metadata = COALESCE(v_profile.snapshot -> 'metadata', c.metadata),
                config_version = v_profile.version,
                updated_at = NOW()
            WHERE c.id = v_profile.erp_config_id AND c.tenant_id::text = v_tenant;

            UPDATE erp_config_profiles
                SET status = 'rolled_back', confirmed_at = NOW()
                WHERE erp_config_id = v_profile.erp_config_id
                  AND status = 'active' AND id <> v_profile.id;
        END IF;

        UPDATE erp_config_profiles
            SET status = 'active',
                confirmed_by = auth.uid(),
                confirmed_at = NOW()
            WHERE id = v_profile.id;

        INSERT INTO sync_audit_log (
            tenant_id, erp_config_id, entity_type, erp_key, action, new_values, processed_by
        ) VALUES (
            v_profile.tenant_id,
            v_profile.erp_config_id,
            'erp_config_profile',
            v_profile.id::text,
            CASE WHEN COALESCE(p_reason, '') ILIKE '%rollback%' THEN 'CONFIG_ROLLBACK' ELSE 'CONFIG_APPLIED' END,
            jsonb_build_object(
                'profile_id', v_profile.id,
                'version', v_profile.version,
                'confirmation', left(p_confirmation, 120),
                'reason', p_reason
            ),
            auth.uid()
        );

        RETURN jsonb_build_object(
            'status', 'activated',
            'profile_id', v_profile.id,
            'version', v_profile.version,
            'config_version', v_profile.version
        );
    END IF;

    UPDATE erp_config_profiles
        SET status = 'reviewed', confirmed_by = auth.uid(), confirmed_at = NOW()
        WHERE id = v_profile.id AND status = 'draft';

    INSERT INTO sync_audit_log (
        tenant_id, erp_config_id, entity_type, erp_key, action, new_values, processed_by
    ) VALUES (
        v_profile.tenant_id,
        v_profile.erp_config_id,
        'erp_config_profile',
        v_profile.id::text,
        'CONFIG_PROFILE_REVIEWED',
        jsonb_build_object('profile_id', v_profile.id, 'version', v_profile.version),
        auth.uid()
    );

    RETURN jsonb_build_object('status', 'reviewed', 'profile_id', v_profile.id);
END $$;

REVOKE ALL ON FUNCTION public.apply_erp_config_profile(UUID, BOOLEAN, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.apply_erp_config_profile(UUID, BOOLEAN, TEXT, TEXT) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.apply_erp_config_profile(UUID, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_erp_config_profile(UUID, BOOLEAN, TEXT, TEXT) TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 9. Views run with the caller's rights, so RLS on the underlying tables
--    applies to them (PostgreSQL 15+). Without this a view over a tenant
--    table returns every tenant's rows. Anonymous access to views is removed.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
    v record;
BEGIN
    FOR v IN
        SELECT c.relname
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'v'
    LOOP
        EXECUTE format('ALTER VIEW public.%I SET (security_invoker = true)', v.relname);
        EXECUTE format('REVOKE ALL ON public.%I FROM anon', v.relname);
    END LOOP;
END $$;
