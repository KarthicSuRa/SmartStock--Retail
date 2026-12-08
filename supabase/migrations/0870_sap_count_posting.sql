-- =============================================================================
-- 0870: Post approved count differences to SAP (physical inventory documents)
--
-- Until now approving a floor count corrected SmartStock's stock but not SAP's.
-- This migration adds the server side of posting that difference to SAP:
--
-- 1. automation_controls gets the key `sap_post_count_differences`. It is
--    PAUSED by default (seeded for every tenant, and a missing row also counts
--    as paused for this key), so nothing reaches SAP until an administrator
--    turns it on.
-- 2. is_store_manager_or_above(): the role check used by the function below.
-- 3. enqueue_count_difference(case, counted qty, note): queues one
--    POST_PHYSICAL_INVENTORY_DIFF message in integration_outbox with the
--    deterministic idempotency key 'PI-<case id>'. posting-worker sends it to
--    SAP (API_PHYSICAL_INVENTORY_DOC_SRV). Plant, storage location, SAP
--    material number and unit come from master data; if any is missing the
--    call fails with an explanation instead of guessing.
--
-- Idempotent.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. The control key
-- ---------------------------------------------------------------------------
ALTER TABLE public.automation_controls DROP CONSTRAINT IF EXISTS automation_controls_control_key_check;
ALTER TABLE public.automation_controls ADD CONSTRAINT automation_controls_control_key_check
    CHECK (control_key IN ('auto_reorder', 'auto_release_critical', 'sap_batch_execute', 'sap_post_count_differences'));

INSERT INTO public.automation_controls (tenant_id, control_key, is_paused, reason)
SELECT t.id, 'sap_post_count_differences', true, 'Off until SAP physical inventory posting is tested'
  FROM public.tenants t
ON CONFLICT (tenant_id, control_key) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Role helper
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_store_manager_or_above()
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
    SELECT COALESCE(public.current_app_role() IN (
        'store_manager', 'district_manager', 'regional_manager',
        'system_admin', 'tenant_admin', 'admin', 'integration_admin'), false);
$$;

-- ---------------------------------------------------------------------------
-- 3. Queue a count difference for SAP
--    Returns {status: 'paused' | 'queued' | 'already_queued', outbox_id?}.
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
    v_tenant   uuid;
    v_paused   boolean;
    v_case     operational_cases%ROWTYPE;
    v_plant    text;
    v_store    text;
    v_matnr    text;
    v_uom      text;
    v_sku      text;
    v_bin      text;
    v_sloc     text;
    v_expected numeric;
    v_case_qty numeric;
    v_key      text := 'PI-' || p_case_id::text;
    v_id       uuid;
    v_label    text;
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

    -- Storage location: the item's mapped bin names it, and it must exist for the plant.
    SELECT l.bin_code INTO v_bin FROM sku_location_map l
     WHERE l.tenant_id = v_tenant AND l.plant_code = v_plant AND l.sku = v_sku;
    IF v_bin IS NULL THEN
        RAISE EXCEPTION 'item % is not mapped to a bin at plant % (sku_location_map); the SAP storage location cannot be determined', v_sku, v_plant USING ERRCODE = '22023';
    END IF;
    SELECT b.storage_location INTO v_sloc FROM storage_bins b
     WHERE b.tenant_id = v_tenant AND b.plant_code = v_plant AND b.bin_code = v_bin;
    IF v_sloc IS NULL THEN
        RAISE EXCEPTION 'bin % at plant % has no storage location (storage_bins)', v_bin, v_plant USING ERRCODE = '22023';
    END IF;
    PERFORM 1 FROM storage_locations sl WHERE sl.tenant_id = v_tenant AND sl.plant_code = v_plant AND sl.code = v_sloc;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'storage location % is not defined for plant % (storage_locations)', v_sloc, v_plant USING ERRCODE = '22023';
    END IF;

    INSERT INTO integration_outbox (tenant_id, destination, operation_type, aggregate_type, aggregate_id,
                                    correlation_id, payload, idempotency_key)
    VALUES (v_tenant, 'SAP', 'POST_PHYSICAL_INVENTORY_DIFF', 'OPERATIONAL_CASE', p_case_id, p_case_id,
            jsonb_build_object(
                'case_id', p_case_id,
                'reference', 'PI' || left(replace(p_case_id::text, '-', ''), 14),
                'plant', v_plant,
                'storage_location', v_sloc,
                'material', v_matnr,
                'sku', v_sku,
                'counted_qty', p_counted_qty,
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
                                   format('Plant %s, storage location %s, counted %s %s (SmartStock expected %s).%s',
                                          v_plant, v_sloc, p_counted_qty, v_uom, coalesce(v_expected::text, 'unknown'),
                                          coalesce(' Note: ' || p_note, '')),
                                   p_case_id::text);
    RETURN jsonb_build_object('status', 'queued', 'outbox_id', v_id);
END;
$$;
REVOKE ALL ON FUNCTION public.enqueue_count_difference(uuid, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.enqueue_count_difference(uuid, numeric, text) TO authenticated;
