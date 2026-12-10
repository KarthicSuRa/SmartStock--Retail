-- 0930_erp_auth_methods.sql
--
-- SAP connections can now authenticate with OAuth 2.0 client credentials,
-- Basic (technical user + password), an API key, or an X.509 client
-- certificate (supabase/functions/_shared/erp-adapter/auth.ts). The
-- erp_configurations.auth_method CHECK has allowed all four since 0150.
--
-- apply_erp_config_profile previously
--   * ignored the profile's auth_method, so a Basic or API-key profile was
--     applied onto a row still marked oauth2, and
--   * replaced auth_config wholesale with the snapshot, which never contains
--     secret values, silently dropping a secret saved on the row.
-- Both are fixed here; everything else is unchanged from 0820.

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
                -- Merge rather than replace: profile snapshots never carry secret
                -- values, so a secret stored on the row must survive the apply.
                auth_method = COALESCE(v_profile.snapshot ->> 'auth_method', c.auth_method),
                auth_config = COALESCE(c.auth_config, '{}'::jsonb)
                              || COALESCE(v_profile.snapshot -> 'auth_config', '{}'::jsonb),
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

REVOKE ALL ON FUNCTION public.apply_erp_config_profile(UUID, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_erp_config_profile(UUID, BOOLEAN, TEXT, TEXT) TO authenticated, service_role;
