-- =============================================================================
-- 0890: POS-timing cutoff and count posting that leaves SAP right
-- (docs/DECISIONS.md, decisions 1 and 3)
--
-- 1. sap_pos_posting_watermarks: per store, when SAP last received POS sales
--    (movement types 251/252 at the plant). Reconciliation explains "SAP is
--    behind" by the net POS movement recorded after this moment. Refreshed from
--    SAP on each reconciliation run by the Edge Functions (service role).
-- 2. automation_controls.limit_value: for sap_post_count_differences, the value
--    above which a count difference is held for an administrator. Default 500.
-- 3. storage_locations.is_sales_location: the location POS sales deplete in
--    SAP. A floor count is posted to it (the count is whole-store).
-- 4. release_held_posting(): an administrator releases a posting that
--    posting-worker put in MANUAL_REVIEW. The release is recorded in the
--    payload so the worker does not hold the same posting for value again.
-- 5. enqueue_count_difference() replaced: the payload now carries store_id,
--    material_id and counted_at; the storage location is no longer derived from
--    the item's bin, posting-worker decides it when it posts.
--
-- Idempotent.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. SAP POS posting watermark
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sap_pos_posting_watermarks (
    tenant_id           uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    store_id            uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
    -- NULL when SAP has no POS posting for the plant (SAP is not fed by POS).
    last_pos_posting_at timestamptz,
    -- SAP: read from SAP. CHECKPOINT: SAP has none, the position's SAP
    -- checkpoint is the cutoff instead.
    source              text NOT NULL CHECK (source IN ('SAP', 'CHECKPOINT')),
    checked_at          timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, store_id),
    CHECK (source <> 'SAP' OR last_pos_posting_at IS NOT NULL)
);
COMMENT ON TABLE public.sap_pos_posting_watermarks IS
    'Latest SAP POS posting (material documents 251/252) per store; the cutoff for "POS sales SAP has not been told about".';

ALTER TABLE public.sap_pos_posting_watermarks ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS sap_pos_posting_watermarks_tenant_read ON public.sap_pos_posting_watermarks;
CREATE POLICY sap_pos_posting_watermarks_tenant_read ON public.sap_pos_posting_watermarks FOR SELECT TO authenticated
    USING (tenant_id::text = public.current_tenant_id());
DROP POLICY IF EXISTS sap_pos_posting_watermarks_service ON public.sap_pos_posting_watermarks;
CREATE POLICY sap_pos_posting_watermarks_service ON public.sap_pos_posting_watermarks FOR ALL TO service_role
    USING (true) WITH CHECK (true);
REVOKE ALL ON public.sap_pos_posting_watermarks FROM PUBLIC, anon;
GRANT SELECT ON public.sap_pos_posting_watermarks TO authenticated;
GRANT ALL ON public.sap_pos_posting_watermarks TO service_role;

-- ---------------------------------------------------------------------------
-- 2. Value limit on the count-posting control
--    Administrators already write automation_controls (policy
--    automation_controls_admin_write, table-level UPDATE grant), which covers
--    the new column.
-- ---------------------------------------------------------------------------
ALTER TABLE public.automation_controls ADD COLUMN IF NOT EXISTS limit_value numeric;
ALTER TABLE public.automation_controls DROP CONSTRAINT IF EXISTS automation_controls_limit_value_check;
ALTER TABLE public.automation_controls ADD CONSTRAINT automation_controls_limit_value_check
    CHECK (limit_value IS NULL OR limit_value >= 0);

-- Tenants created after 0870 have no row yet; a missing row means paused.
INSERT INTO public.automation_controls (tenant_id, control_key, is_paused, reason)
SELECT t.id, 'sap_post_count_differences', true, 'Off until SAP physical inventory posting is tested'
  FROM public.tenants t
ON CONFLICT (tenant_id, control_key) DO NOTHING;

UPDATE public.automation_controls
   SET limit_value = 500
 WHERE control_key = 'sap_post_count_differences' AND limit_value IS NULL;

-- ---------------------------------------------------------------------------
-- 3. The sales storage location
-- ---------------------------------------------------------------------------
ALTER TABLE public.storage_locations ADD COLUMN IF NOT EXISTS is_sales_location boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.storage_locations.is_sales_location IS
    'The SAP storage location POS sales deplete. Whole-store counts are posted here. At most one per plant.';
CREATE UNIQUE INDEX IF NOT EXISTS uq_storage_locations_one_sales_location
    ON public.storage_locations (tenant_id, plant_code) WHERE is_sales_location;

-- ---------------------------------------------------------------------------
-- 4. Release a held posting (administrators)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.release_held_posting(p_id uuid, p_note text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    n integer;
BEGIN
    IF NOT public.is_tenant_admin() THEN
        RAISE EXCEPTION 'only administrators can release held SAP postings' USING ERRCODE = '42501';
    END IF;
    IF p_note IS NULL OR length(trim(p_note)) < 5 THEN
        RAISE EXCEPTION 'a note of at least 5 characters is required to release a held posting' USING ERRCODE = '22023';
    END IF;
    UPDATE public.integration_outbox
       SET status = 'PENDING', attempts = 0, next_attempt_at = now(), locked_at = NULL, locked_by = NULL,
           last_error_code = NULL,
           payload = payload || jsonb_build_object('release', jsonb_build_object(
               'released_by', auth.uid(), 'released_at', now(), 'note', trim(p_note)))
     WHERE id = p_id
       AND tenant_id::text = public.current_tenant_id()
       AND status = 'MANUAL_REVIEW';
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n = 0 THEN
        RAISE EXCEPTION 'message not found or not held for review' USING ERRCODE = 'P0002';
    END IF;
    PERFORM public.log_user_action('sap', 'Held SAP posting released', p_id::text, 'success', trim(p_note), p_id::text);
END;
$$;
REVOKE ALL ON FUNCTION public.release_held_posting(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_held_posting(uuid, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 5. enqueue_count_difference: payload for the worker that decides the location
--    and the quantity (decision 1). Returns {status: 'paused' | 'queued' |
--    'already_queued', outbox_id?}.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enqueue_count_difference(
    p_case_id     uuid,
    p_counted_qty numeric,
    p_note        text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_tenant     uuid;
    v_paused     boolean;
    v_case       operational_cases%ROWTYPE;
    v_plant      text;
    v_matnr      text;
    v_uom        text;
    v_sku        text;
    v_expected   numeric;
    v_case_qty   numeric;
    v_counted_at timestamptz;
    v_key        text := 'PI-' || p_case_id::text;
    v_id         uuid;
    v_label      text;
BEGIN
    IF NOT public.is_store_manager_or_above() THEN
        RAISE EXCEPTION 'only store managers and above can queue SAP count postings' USING ERRCODE = '42501';
    END IF;
    v_tenant := public.current_tenant_id()::uuid;
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'not signed in to a tenant' USING ERRCODE = '42501';
    END IF;
    IF p_counted_qty IS NULL OR p_counted_qty < 0 THEN
        RAISE EXCEPTION 'the counted quantity must be zero or more' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_case FROM operational_cases WHERE id = p_case_id AND tenant_id = v_tenant;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'case not found' USING ERRCODE = 'P0002';
    END IF;
    v_label := coalesce(v_case.sku, p_case_id::text);

    -- A missing row means paused for this key (unlike the older controls).
    SELECT c.is_paused INTO v_paused FROM automation_controls c
     WHERE c.tenant_id = v_tenant AND c.control_key = 'sap_post_count_differences';
    IF coalesce(v_paused, true) THEN
        PERFORM public.log_user_action('sap', 'Count difference not posted to SAP (paused)', v_label, 'warning',
                                       'Posting of count differences to SAP is paused by an administrator.', p_case_id::text);
        RETURN jsonb_build_object('status', 'paused');
    END IF;

    IF v_case.status NOT IN ('APPROVED', 'RESOLVED') THEN
        RAISE EXCEPTION 'the case has not been approved yet (status %)', v_case.status USING ERRCODE = '22023';
    END IF;

    -- The quantity must be the one the floor count recorded on the case.
    v_case_qty := nullif(v_case.recommended_action ->> 'counted_qty', '')::numeric;
    IF v_case_qty IS NULL THEN
        RAISE EXCEPTION 'case % has no floor count; only counted quantities are posted to SAP', p_case_id USING ERRCODE = '22023';
    END IF;
    IF v_case_qty <> p_counted_qty THEN
        RAISE EXCEPTION 'counted quantity % does not match the case (%)', p_counted_qty, v_case_qty USING ERRCODE = '22023';
    END IF;
    v_expected := nullif(v_case.recommended_action ->> 'expected_at_count', '')::numeric;

    -- When the count was taken: the floor count task (worker_result.counted_at)
    -- or the cycle count record (physical_counts.counted_at). Without it the
    -- sales and scraps recorded before the count cannot be separated from those
    -- after it, so nothing is queued.
    IF nullif(v_case.recommended_action ->> 'count_task_id', '') IS NOT NULL THEN
        SELECT nullif(t.worker_result ->> 'counted_at', '')::timestamptz INTO v_counted_at
          FROM workflow_tasks t
         WHERE t.id = (v_case.recommended_action ->> 'count_task_id')::uuid AND t.tenant_id = v_tenant;
    END IF;
    IF v_counted_at IS NULL AND nullif(v_case.recommended_action ->> 'physical_count_id', '') IS NOT NULL THEN
        SELECT pc.counted_at INTO v_counted_at
          FROM physical_counts pc
         WHERE pc.id = (v_case.recommended_action ->> 'physical_count_id')::uuid AND pc.tenant_id = v_tenant;
    END IF;
    IF v_counted_at IS NULL THEN
        RAISE EXCEPTION 'the time of the count is not recorded for case %; it cannot be posted to SAP', p_case_id USING ERRCODE = '22023';
    END IF;

    -- Plant
    SELECT s.sap_plant_code INTO v_plant FROM stores s
     WHERE s.id = v_case.location_id AND s.tenant_id = v_tenant;
    IF v_plant IS NULL OR length(trim(v_plant)) = 0 THEN
        RAISE EXCEPTION 'no SAP plant is configured for the case''s store (stores.sap_plant_code)' USING ERRCODE = '22023';
    END IF;

    -- SAP material and unit
    SELECT m.erp_material_number, m.base_uom, m.sku INTO v_matnr, v_uom, v_sku FROM material_master m
     WHERE m.id = v_case.material_id AND m.tenant_id = v_tenant;
    IF v_matnr IS NULL OR length(trim(v_matnr)) = 0 THEN
        RAISE EXCEPTION 'no SAP material number is known for this item (material_master.erp_material_number)' USING ERRCODE = '22023';
    END IF;
    IF v_uom IS NULL OR length(trim(v_uom)) = 0 THEN
        RAISE EXCEPTION 'no base unit of measure is known for this item (material_master.base_uom)' USING ERRCODE = '22023';
    END IF;

    INSERT INTO integration_outbox (tenant_id, destination, operation_type, aggregate_type, aggregate_id,
                                    correlation_id, payload, idempotency_key)
    VALUES (v_tenant, 'SAP', 'POST_PHYSICAL_INVENTORY_DIFF', 'OPERATIONAL_CASE', p_case_id, p_case_id,
            jsonb_build_object(
                'case_id', p_case_id,
                'reference', 'PI' || left(replace(p_case_id::text, '-', ''), 14),
                'store_id', v_case.location_id,
                'plant', v_plant,
                'material_id', v_case.material_id,
                'material', v_matnr,
                'sku', v_sku,
                'counted_qty', p_counted_qty,
                'counted_at', v_counted_at,
                'uom', v_uom,
                'expected_qty', v_expected,
                'note', p_note,
                'requested_by', auth.uid()),
            v_key)
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id INTO v_id;

    IF v_id IS NULL THEN
        SELECT o.id INTO v_id FROM integration_outbox o WHERE o.idempotency_key = v_key AND o.tenant_id = v_tenant;
        RETURN jsonb_build_object('status', 'already_queued', 'outbox_id', v_id);
    END IF;

    PERFORM public.log_user_action('sap', 'Count difference queued for SAP', v_label, 'success',
                                   format('Plant %s, counted %s %s at %s (SmartStock expected %s). The storage location and the quantity are decided when it is posted.%s',
                                          v_plant, p_counted_qty, v_uom, v_counted_at, coalesce(v_expected::text, 'unknown'),
                                          coalesce(' Note: ' || p_note, '')),
                                   p_case_id::text);
    RETURN jsonb_build_object('status', 'queued', 'outbox_id', v_id);
END;
$$;
REVOKE ALL ON FUNCTION public.enqueue_count_difference(uuid, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.enqueue_count_difference(uuid, numeric, text) TO authenticated;
