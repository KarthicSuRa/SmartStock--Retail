-- =============================================================================
-- Migration 1080: undo a received delivery
-- =============================================================================
-- Same rules as undoing a write-off: your own for 15 minutes, a manager for 24
-- hours, never after the item has been counted. The order waits for its
-- delivery again.

CREATE OR REPLACE FUNCTION public.receive_delivery(p_requisition uuid, p_qty numeric, p_expiry date DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_pr staged_prs%ROWTYPE;
    v_ordered numeric;
    v_promised int;
    v_actual int;
    v_ref text;
BEGIN
    IF auth.uid() IS NULL OR public.is_read_only() THEN
        RAISE EXCEPTION 'your account cannot receive deliveries' USING ERRCODE = '42501';
    END IF;
    IF NOT public.can_receive_here() THEN
        RAISE EXCEPTION 'SAP is connected: book this delivery in SAP.' USING ERRCODE = 'P0001';
    END IF;
    -- The lock makes two people receiving the same order take turns.
    SELECT * INTO v_pr FROM staged_prs
     WHERE id = p_requisition AND tenant_id::text = public.current_tenant_id() FOR UPDATE;
    IF v_pr.id IS NULL OR NOT public.can_access_store(v_pr.store_id) THEN
        RAISE EXCEPTION 'order not found' USING ERRCODE = '42501';
    END IF;
    IF v_pr.status <> 'raised_in_sap' OR v_pr.fulfillment_method = 'STO' THEN
        RAISE EXCEPTION 'This order is not waiting for a delivery.' USING ERRCODE = 'P0001';
    END IF;
    v_ordered := COALESCE(v_pr.qty_rounded, v_pr.qty_requested);
    IF p_qty IS NULL OR p_qty < 0 OR p_qty > 2 * v_ordered THEN
        RAISE EXCEPTION 'Enter what arrived: between 0 and twice the order.' USING ERRCODE = '22023';
    END IF;
    IF p_expiry IS NOT NULL AND p_expiry < current_date THEN
        RAISE EXCEPTION 'That expiry date has passed. Refuse the delivery instead.' USING ERRCODE = '22023';
    END IF;

    UPDATE staged_prs SET status = 'completed' WHERE id = v_pr.id;
    SELECT 'RECEIPT-' || v_pr.id || '-' || count(*) INTO v_ref FROM inventory_events
     WHERE tenant_id = v_pr.tenant_id AND reference_type = 'RECEIPT_UNDO' AND reference_id = v_pr.id::text;

    IF p_qty > 0 THEN
        PERFORM insert_inventory_event_with_projection(jsonb_build_object(
            'tenant_id', v_pr.tenant_id, 'location_id', v_pr.store_id, 'material_id', v_pr.material_id,
            'event_type', 'GOODS_RECEIPT', 'quantity_delta', p_qty, 'unit_of_measure', v_pr.uom,
            'source_system', 'PWA', 'source_event_id', v_ref, 'business_timestamp', now(),
            'reference_type', 'REQUISITION', 'reference_id', v_pr.id::text,
            'raw_payload', jsonb_build_object('sku', v_pr.sku, 'ordered', v_ordered),
            'metadata', jsonb_build_object('posted_by', auth.uid(), 'channel', 'receiving')));
        IF p_expiry IS NOT NULL THEN
            PERFORM record_batch_receipt(v_pr.tenant_id, v_pr.store_id, v_pr.material_id,
                ('RCV-' || left(v_pr.id::text, 8))::varchar, NULL, p_expiry, p_qty, v_pr.uom, v_ref);
        END IF;
    END IF;

    -- Supplier performance.
    IF v_pr.vendor_id IS NOT NULL THEN
        SELECT planned_delivery_days INTO v_promised FROM material_vendor_link
         WHERE tenant_id = v_pr.tenant_id AND material_id = v_pr.material_id AND vendor_id = v_pr.vendor_id LIMIT 1;
        v_actual := current_date - COALESCE(v_pr.raised_at, v_pr.created_at)::date;
        INSERT INTO lead_time_actuals (tenant_id, material_id, vendor_id, store_id, staged_pr_id, qty_ordered, order_submitted_at,
                                       actual_delivery_date, promised_lead_days, actual_lead_days, drift_days)
        VALUES (v_pr.tenant_id, v_pr.material_id, v_pr.vendor_id, v_pr.store_id, v_pr.id, v_ordered,
                COALESCE(v_pr.raised_at, v_pr.created_at), current_date, v_promised, v_actual, v_actual - v_promised);
    END IF;

    RETURN jsonb_build_object('received', p_qty, 'short', GREATEST(v_ordered - p_qty, 0));
END $$;
REVOKE ALL ON FUNCTION public.receive_delivery(uuid, numeric, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.receive_delivery(uuid, numeric, date) TO authenticated;

CREATE OR REPLACE FUNCTION public.undo_receipt(p_event_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_event inventory_events%ROWTYPE;
    v_pr staged_prs%ROWTYPE;
    v_queue projection_queue%ROWTYPE;
    v_mine boolean;
    v_manager boolean;
    v_qty numeric;
BEGIN
    IF auth.uid() IS NULL OR public.is_read_only() THEN
        RAISE EXCEPTION 'your account cannot undo a delivery' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_event FROM inventory_events
     WHERE id = p_event_id AND tenant_id::text = public.current_tenant_id()
       AND event_type = 'GOODS_RECEIPT' AND source_system = 'PWA' AND reference_type = 'REQUISITION';
    IF v_event.id IS NULL OR NOT public.can_access_store(v_event.location_id) THEN
        RAISE EXCEPTION 'delivery not found' USING ERRCODE = '42501';
    END IF;
    v_mine := COALESCE(v_event.metadata ->> 'posted_by' = auth.uid()::text, false);
    v_manager := public.is_tenant_admin()
        OR COALESCE(public.current_app_role() IN ('store_manager', 'district_manager', 'regional_manager'), false);
    IF NOT ((v_mine AND v_event.received_timestamp > now() - INTERVAL '15 minutes')
            OR (v_manager AND v_event.received_timestamp > now() - INTERVAL '24 hours')) THEN
        RAISE EXCEPTION 'You can undo your own delivery for 15 minutes; after that ask a manager (up to 24 hours).' USING ERRCODE = 'P0001';
    END IF;

    -- The lock on the order makes two undo requests take turns.
    SELECT * INTO v_pr FROM staged_prs WHERE id = v_event.reference_id::uuid AND tenant_id = v_event.tenant_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM inventory_events WHERE tenant_id = v_event.tenant_id AND source_system = 'PWA'
                 AND source_event_id = 'UNDO-' || v_event.id) THEN
        RAISE EXCEPTION 'This delivery has already been undone.' USING ERRCODE = 'P0001';
    END IF;
    SELECT * INTO v_queue FROM projection_queue WHERE event_id = v_event.id;
    IF v_queue.status IS DISTINCT FROM 'COMPLETED' THEN
        RAISE EXCEPTION 'The delivery is still being recorded. Try again in a minute.' USING ERRCODE = 'P0001';
    END IF;
    IF EXISTS (SELECT 1 FROM physical_counts
                WHERE tenant_id = v_event.tenant_id AND store_id = v_event.location_id
                  AND material_id = v_event.material_id AND counted_at >= v_event.business_timestamp)
       OR EXISTS (SELECT 1 FROM inventory_events
                   WHERE tenant_id = v_event.tenant_id AND location_id = v_event.location_id AND material_id = v_event.material_id
                     AND event_type IN ('PHYSICAL_COUNT', 'COUNT_ADJUSTMENT', 'SAP_CHECKPOINT')
                     AND received_timestamp > v_event.received_timestamp) THEN
        RAISE EXCEPTION 'This item has been counted since the delivery, so it cannot be undone.' USING ERRCODE = 'P0001';
    END IF;

    v_qty := abs(v_event.quantity_delta);
    PERFORM insert_inventory_event_with_projection(jsonb_build_object(
        'tenant_id', v_event.tenant_id, 'location_id', v_event.location_id, 'material_id', v_event.material_id,
        'event_type', 'MANUAL_ADJUSTMENT', 'quantity_delta', -v_qty, 'unit_of_measure', v_event.unit_of_measure,
        'source_system', 'PWA', 'source_event_id', 'UNDO-' || v_event.id, 'business_timestamp', now(),
        'causation_id', v_event.id, 'reference_type', 'RECEIPT_UNDO', 'reference_id', v_event.reference_id,
        'raw_payload', jsonb_build_object('sku', v_event.raw_payload ->> 'sku', 'reason', 'Delivery undone'),
        'metadata', jsonb_build_object('posted_by', auth.uid(), 'channel', 'undo')));

    -- The dated batch this delivery added, as far as it is still there.
    UPDATE inventory_batches b
       SET remaining_qty = GREATEST(b.remaining_qty - v_qty, 0),
           initial_qty = GREATEST(b.initial_qty - v_qty, 0),
           status = CASE WHEN b.remaining_qty - v_qty <= 0 THEN 'written_off' ELSE b.status END
      FROM inventory_batch_receipts r
     WHERE r.tenant_id = v_event.tenant_id AND r.gr_id = v_event.source_event_id
       AND b.tenant_id = r.tenant_id AND b.store_id = r.store_id AND b.material_id = r.material_id AND b.batch_number = r.batch_number;
    DELETE FROM inventory_batch_receipts WHERE tenant_id = v_event.tenant_id AND gr_id = v_event.source_event_id;
    DELETE FROM lead_time_actuals WHERE tenant_id = v_event.tenant_id AND staged_pr_id = v_pr.id;
    UPDATE staged_prs SET status = 'raised_in_sap' WHERE id = v_pr.id AND status = 'completed';

    RETURN jsonb_build_object('removed', v_qty);
END $$;
REVOKE ALL ON FUNCTION public.undo_receipt(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.undo_receipt(uuid) TO authenticated;
