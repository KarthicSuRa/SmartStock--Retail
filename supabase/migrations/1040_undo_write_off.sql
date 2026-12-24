-- =============================================================================
-- Migration 1040: undo a write-off
-- =============================================================================
-- A mistyped write-off went straight into stock with no way back.
--   * projection_queue.applied_delta: what a write-off actually removed (stock
--     never goes below zero, so it can be less than what was typed).
--   * consume_batches_fefo() also records which batches it took from.
--   * undo_write_off() returns exactly that stock, once, as a new ledger entry.
-- Write-offs applied before this migration cannot be undone.
-- Apply before deploying projection-worker.

ALTER TABLE public.projection_queue ADD COLUMN IF NOT EXISTS applied_delta NUMERIC(15, 4);
ALTER TABLE public.inventory_batch_consumptions ADD COLUMN IF NOT EXISTS batches JSONB NOT NULL DEFAULT '[]';

CREATE OR REPLACE FUNCTION public.consume_batches_fefo(
    p_tenant   UUID,
    p_store    UUID,
    p_material UUID,
    p_qty      NUMERIC,
    p_event_id UUID DEFAULT NULL
)
RETURNS NUMERIC     -- quantity taken from batches (<= p_qty)
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_need      NUMERIC := ABS(COALESCE(p_qty, 0));
    v_requested NUMERIC := ABS(COALESCE(p_qty, 0));
    v_take      NUMERIC;
    v_rows      INTEGER;
    v_batch     RECORD;
    v_taken     JSONB := '[]';
BEGIN
    IF v_need <= 0 THEN
        RETURN 0;
    END IF;

    IF p_event_id IS NOT NULL THEN
        INSERT INTO inventory_batch_consumptions (event_id, tenant_id, store_id, material_id, qty_requested, qty_consumed)
        VALUES (p_event_id, p_tenant, p_store, p_material, v_requested, 0)
        ON CONFLICT (event_id) DO NOTHING;
        GET DIAGNOSTICS v_rows = ROW_COUNT;
        IF v_rows = 0 THEN
            RETURN (SELECT qty_consumed FROM inventory_batch_consumptions WHERE event_id = p_event_id);
        END IF;
    END IF;

    FOR v_batch IN
        SELECT id, remaining_qty
        FROM inventory_batches
        WHERE tenant_id = p_tenant
          AND store_id = p_store
          AND material_id = p_material
          AND status = 'active'
          AND remaining_qty > 0
        ORDER BY expiry_date ASC, created_at ASC, id ASC
        FOR UPDATE
    LOOP
        EXIT WHEN v_need <= 0;
        v_take := LEAST(v_batch.remaining_qty, v_need);
        UPDATE inventory_batches
        SET remaining_qty = remaining_qty - v_take,
            status = CASE WHEN remaining_qty - v_take <= 0 THEN 'sold' ELSE status END
        WHERE id = v_batch.id;
        v_need := v_need - v_take;
        v_taken := v_taken || jsonb_build_object('id', v_batch.id, 'qty', v_take);
    END LOOP;

    IF p_event_id IS NOT NULL THEN
        UPDATE inventory_batch_consumptions
        SET qty_consumed = v_requested - v_need, batches = v_taken
        WHERE event_id = p_event_id;
    END IF;
    RETURN v_requested - v_need;
END;
$$;
REVOKE ALL ON FUNCTION public.consume_batches_fefo(UUID, UUID, UUID, NUMERIC, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_batches_fefo(UUID, UUID, UUID, NUMERIC, UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.undo_write_off(p_event_id UUID)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_event inventory_events%ROWTYPE;
    v_queue projection_queue%ROWTYPE;
    v_mine BOOLEAN;
    v_manager BOOLEAN;
    v_batch JSONB;
BEGIN
    IF auth.uid() IS NULL OR public.is_read_only() THEN
        RAISE EXCEPTION 'your account cannot undo a write-off' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_event FROM inventory_events
     WHERE id = p_event_id AND tenant_id::text = public.current_tenant_id()
       AND event_type = 'DAMAGE' AND source_system = 'PWA';
    IF v_event.id IS NULL OR NOT public.can_access_store(v_event.location_id) THEN
        RAISE EXCEPTION 'write-off not found' USING ERRCODE = '42501';
    END IF;

    v_mine := COALESCE(v_event.metadata ->> 'posted_by' = auth.uid()::text, false);
    v_manager := public.is_tenant_admin()
        OR COALESCE(public.current_app_role() IN ('store_manager', 'district_manager', 'regional_manager'), false);
    IF NOT ((v_mine AND v_event.received_timestamp > now() - INTERVAL '15 minutes')
            OR (v_manager AND v_event.received_timestamp > now() - INTERVAL '24 hours')) THEN
        RAISE EXCEPTION 'You can undo your own write-off for 15 minutes; after that ask a manager (up to 24 hours).'
            USING ERRCODE = 'P0001';
    END IF;

    -- The lock makes two undo requests take turns.
    SELECT * INTO v_queue FROM projection_queue WHERE event_id = v_event.id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM inventory_events
                WHERE tenant_id = v_event.tenant_id AND source_system = 'PWA'
                  AND source_event_id = 'UNDO-' || v_event.id) THEN
        RAISE EXCEPTION 'This write-off has already been undone.' USING ERRCODE = 'P0001';
    END IF;
    IF v_queue.id IS NULL THEN
        RAISE EXCEPTION 'This write-off never changed stock, so there is nothing to undo.' USING ERRCODE = 'P0001';
    END IF;
    IF v_queue.status IN ('PENDING', 'PROCESSING') THEN
        RAISE EXCEPTION 'The write-off is still being recorded. Try again in a minute.' USING ERRCODE = 'P0001';
    END IF;
    IF v_queue.status <> 'COMPLETED' OR v_queue.applied_delta IS NULL THEN
        RAISE EXCEPTION 'This write-off cannot be undone. Count the item instead.' USING ERRCODE = 'P0001';
    END IF;

    -- A later count or SAP figure already reflects what is on the shelf.
    IF EXISTS (SELECT 1 FROM physical_counts
                WHERE tenant_id = v_event.tenant_id AND store_id = v_event.location_id
                  AND material_id = v_event.material_id AND counted_at >= v_event.business_timestamp)
       OR EXISTS (SELECT 1 FROM workflow_tasks t JOIN operational_cases c ON c.id = t.operational_case_id
                   WHERE t.tenant_id = v_event.tenant_id AND t.location_id = v_event.location_id
                     AND c.material_id = v_event.material_id
                     AND (t.worker_result ->> 'counted_at')::timestamptz >= v_event.business_timestamp)
       OR EXISTS (SELECT 1 FROM inventory_events
                   WHERE tenant_id = v_event.tenant_id AND location_id = v_event.location_id
                     AND material_id = v_event.material_id
                     AND event_type IN ('PHYSICAL_COUNT', 'COUNT_ADJUSTMENT', 'SAP_CHECKPOINT')
                     AND received_timestamp > v_event.received_timestamp) THEN
        RAISE EXCEPTION 'This item has been counted since the write-off, so it cannot be undone.' USING ERRCODE = 'P0001';
    END IF;

    PERFORM insert_inventory_event_with_projection(jsonb_build_object(
        'tenant_id', v_event.tenant_id,
        'location_id', v_event.location_id,
        'material_id', v_event.material_id,
        'event_type', 'MANUAL_ADJUSTMENT',
        'quantity_delta', v_queue.applied_delta,
        'unit_of_measure', v_event.unit_of_measure,
        'source_system', 'PWA',
        'source_event_id', 'UNDO-' || v_event.id,
        'business_timestamp', now(),
        'causation_id', v_event.id,
        'reference_type', 'DAMAGE_UNDO',
        'reference_id', v_event.id::text,
        'raw_payload', jsonb_build_object('sku', v_event.raw_payload ->> 'sku', 'reason', 'Write-off undone'),
        'metadata', jsonb_build_object('posted_by', auth.uid(), 'channel', 'undo')));

    FOR v_batch IN
        SELECT b FROM inventory_batch_consumptions c, jsonb_array_elements(c.batches) b WHERE c.event_id = v_event.id
    LOOP
        UPDATE inventory_batches
           SET remaining_qty = remaining_qty + (v_batch ->> 'qty')::numeric,
               status = CASE WHEN status = 'sold' THEN 'active' ELSE status END
         WHERE id = (v_batch ->> 'id')::uuid;
    END LOOP;

    RETURN jsonb_build_object('returned', v_queue.applied_delta);
END $$;
REVOKE ALL ON FUNCTION public.undo_write_off(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.undo_write_off(UUID) TO authenticated;
