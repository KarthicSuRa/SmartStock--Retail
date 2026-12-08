-- =============================================================================
-- 0910: Purchasing levels (docs/DECISIONS.md, decision 0)
--
--   Level 1 "RECOMMEND" (default): SmartStock recommends, a planner approves,
--     a buyer raises the requisition in SAP and marks it "Raised in SAP".
--     Nothing is written to SAP.
--   Level 2 "SAP_REQUISITIONS": approved recommendations are created as
--     purchase requisitions in SAP.
--
-- 1. purchasing_settings: the tenant's level. A missing row means RECOMMEND.
--    Clients read it; it changes only through set_purchasing_mode (admin).
-- 2. staged_prs: new status 'raised_in_sap' and who/when/reference columns.
-- 3. mark_raised_in_sap: approved -> raised_in_sap, planner roles.
--
-- Idempotent.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. purchasing_settings
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.purchasing_settings (
    tenant_id  uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
    mode       text NOT NULL DEFAULT 'RECOMMEND' CHECK (mode IN ('RECOMMEND', 'SAP_REQUISITIONS')),
    changed_by uuid,
    changed_at timestamptz NOT NULL DEFAULT now(),
    reason     text
);

ALTER TABLE public.purchasing_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS purchasing_settings_tenant_read ON public.purchasing_settings;
CREATE POLICY purchasing_settings_tenant_read ON public.purchasing_settings FOR SELECT TO authenticated
    USING (tenant_id::text = public.current_tenant_id());
DROP POLICY IF EXISTS purchasing_settings_service ON public.purchasing_settings;
CREATE POLICY purchasing_settings_service ON public.purchasing_settings FOR ALL TO service_role
    USING (true) WITH CHECK (true);
REVOKE ALL ON public.purchasing_settings FROM anon, authenticated;
GRANT SELECT ON public.purchasing_settings TO authenticated;
GRANT ALL ON public.purchasing_settings TO service_role;

CREATE OR REPLACE FUNCTION public.set_purchasing_mode(p_mode text, p_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_tenant uuid;
    v_old    text;
BEGIN
    IF auth.uid() IS NULL OR public.current_tenant_id() IS NULL THEN
        RAISE EXCEPTION 'not signed in to a tenant' USING ERRCODE = '42501';
    END IF;
    IF NOT public.is_tenant_admin() THEN
        RAISE EXCEPTION 'only administrators can change the purchasing level' USING ERRCODE = '42501';
    END IF;
    IF p_mode NOT IN ('RECOMMEND', 'SAP_REQUISITIONS') THEN
        RAISE EXCEPTION 'mode must be RECOMMEND or SAP_REQUISITIONS' USING ERRCODE = '22023';
    END IF;
    IF length(trim(coalesce(p_reason, ''))) < 5 THEN
        RAISE EXCEPTION 'a reason of at least 5 characters is required' USING ERRCODE = '22023';
    END IF;

    v_tenant := public.current_tenant_id()::uuid;
    SELECT mode INTO v_old FROM public.purchasing_settings WHERE tenant_id = v_tenant;

    INSERT INTO public.purchasing_settings (tenant_id, mode, changed_by, changed_at, reason)
    VALUES (v_tenant, p_mode, auth.uid(), now(), trim(p_reason))
    ON CONFLICT (tenant_id) DO UPDATE
        SET mode = EXCLUDED.mode, changed_by = EXCLUDED.changed_by,
            changed_at = EXCLUDED.changed_at, reason = EXCLUDED.reason;

    PERFORM public.log_user_action(
        'procurement',
        'Purchasing level changed',
        coalesce(v_old, 'RECOMMEND') || ' -> ' || p_mode,
        'success',
        trim(p_reason),
        v_tenant::text);
END;
$$;
REVOKE ALL ON FUNCTION public.set_purchasing_mode(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_purchasing_mode(text, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 2. staged_prs: 'raised_in_sap' and who/when/reference
-- ---------------------------------------------------------------------------
ALTER TABLE public.staged_prs ADD COLUMN IF NOT EXISTS raised_by    uuid REFERENCES auth.users(id);
ALTER TABLE public.staged_prs ADD COLUMN IF NOT EXISTS raised_at    timestamptz;
ALTER TABLE public.staged_prs ADD COLUMN IF NOT EXISTS sap_reference text;

DO $$
DECLARE c record;
BEGIN
    FOR c IN
        SELECT conname FROM pg_constraint
         WHERE conrelid = 'public.staged_prs'::regclass AND contype = 'c'
           AND pg_get_constraintdef(oid) LIKE '%submitted_to_erp%'
    LOOP
        EXECUTE format('ALTER TABLE public.staged_prs DROP CONSTRAINT %I', c.conname);
    END LOOP;
    ALTER TABLE public.staged_prs ADD CONSTRAINT staged_prs_status_check CHECK (status IN (
        'staged', 'manager_review', 'approved', 'rejected', 'raised_in_sap',
        'submitted_to_erp', 'erp_accepted', 'erp_rejected', 'completed'));
END $$;

-- The reorder engine reads open requisitions per store and material.
CREATE INDEX IF NOT EXISTS idx_staged_on_order ON public.staged_prs (tenant_id, store_id, material_id)
    WHERE status IN ('staged', 'manager_review', 'approved', 'raised_in_sap', 'submitted_to_erp', 'erp_accepted');

-- ---------------------------------------------------------------------------
-- 3. mark_raised_in_sap
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.mark_raised_in_sap(p_staged_pr_id uuid, p_sap_reference text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_status text;
    v_ref    text := nullif(trim(coalesce(p_sap_reference, '')), '');
BEGIN
    IF auth.uid() IS NULL OR public.current_tenant_id() IS NULL THEN
        RAISE EXCEPTION 'not signed in to a tenant' USING ERRCODE = '42501';
    END IF;
    IF NOT public.is_planner() THEN
        RAISE EXCEPTION 'your role cannot mark requisitions as raised in SAP' USING ERRCODE = '42501';
    END IF;
    IF v_ref IS NOT NULL AND length(v_ref) > 50 THEN
        RAISE EXCEPTION 'the SAP reference is at most 50 characters' USING ERRCODE = '22023';
    END IF;

    SELECT status INTO v_status FROM public.staged_prs
     WHERE id = p_staged_pr_id AND tenant_id::text = public.current_tenant_id()
     FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'requisition not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_status <> 'approved' THEN
        RAISE EXCEPTION 'only an approved requisition can be marked raised in SAP (this one is %)', v_status
            USING ERRCODE = '22023';
    END IF;

    UPDATE public.staged_prs
       SET status = 'raised_in_sap', raised_by = auth.uid(), raised_at = now(), sap_reference = v_ref
     WHERE id = p_staged_pr_id;

    PERFORM public.log_user_action('procurement', 'Requisition marked raised in SAP',
        coalesce(v_ref, 'no SAP reference'), 'success', NULL, p_staged_pr_id::text);
END;
$$;
REVOKE ALL ON FUNCTION public.mark_raised_in_sap(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_raised_in_sap(uuid, text) TO authenticated;
