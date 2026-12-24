-- =============================================================================
-- Migration 1070: report an empty shelf, receive a delivery
-- =============================================================================
--   * report_empty_shelf(): one tap on the floor gives the store a task, and a
--     stock-out case when SmartStock also has none. It never changes stock.
--   * receive_delivery(): books what arrived for a requisition raised in SAP.
--     Only while no SAP connection is active: with SAP connected, receipts come
--     from SAP, and booking them here too would count them twice.

CREATE OR REPLACE FUNCTION public.report_empty_shelf(p_store uuid, p_material uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_tenant uuid := public.current_tenant_id()::uuid;
    v_plant text;
    v_item material_master%ROWTYPE;
    v_stock numeric;
    v_title text;
    v_new boolean := false;
BEGIN
    IF auth.uid() IS NULL OR public.is_read_only() THEN
        RAISE EXCEPTION 'your account cannot report shelves' USING ERRCODE = '42501';
    END IF;
    SELECT sap_plant_code INTO v_plant FROM stores WHERE id = p_store AND tenant_id = v_tenant;
    SELECT * INTO v_item FROM material_master WHERE id = p_material AND tenant_id = v_tenant;
    IF v_plant IS NULL OR v_item.id IS NULL OR NOT public.can_access_store(p_store) THEN
        RAISE EXCEPTION 'item or store not found' USING ERRCODE = '42501';
    END IF;

    -- Two people tapping the same shelf give one task.
    PERFORM pg_advisory_xact_lock(hashtextextended('shelf:' || p_store || ':' || p_material, 0));
    SELECT COALESCE(estimated_on_hand, 0) INTO v_stock FROM inventory_position
     WHERE tenant_id = v_tenant AND location_id = p_store AND material_id = p_material;
    v_stock := COALESCE(v_stock, 0);
    v_title := 'Shelf empty: ' || v_item.description;

    IF NOT EXISTS (SELECT 1 FROM store_tasks WHERE tenant_id = v_tenant AND plant_code = v_plant
                     AND sku = v_item.sku AND title = v_title AND status IN ('open', 'in_progress')) THEN
        INSERT INTO store_tasks (tenant_id, plant_code, title, task_type, priority, sku, location, created_by, created_source)
        VALUES (v_tenant, v_plant, v_title, 'replenish', 'high', v_item.sku,
                CASE WHEN v_stock > 0 THEN 'Check the back store and refill. If there is none, count the item.'
                     ELSE 'No stock expected. Check the order.' END,
                auth.uid(), 'replenishment');
        v_new := true;
    END IF;

    IF v_stock <= 0 AND NOT EXISTS (
        SELECT 1 FROM operational_cases WHERE tenant_id = v_tenant AND location_id = p_store AND material_id = p_material
           AND case_type = 'STOCKOUT_RISK' AND status IN ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_APPROVAL')) THEN
        INSERT INTO operational_cases (tenant_id, case_type, severity, status, location_id, material_id, sku, financial_exposure, due_at, recommended_action)
        VALUES (v_tenant, 'STOCKOUT_RISK', 'CRITICAL', 'OPEN', p_store, p_material, v_item.sku, NULL, now() + INTERVAL '4 hours',
                jsonb_build_object('action', 'REORDER', 'reason', 'Reported empty on the shelf, and SmartStock has none either.'));
    END IF;

    RETURN jsonb_build_object('task_created', v_new, 'stock_expected', v_stock > 0);
END $$;
REVOKE ALL ON FUNCTION public.report_empty_shelf(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.report_empty_shelf(uuid, uuid) TO authenticated;

-- True when deliveries are booked in SmartStock rather than synced from SAP.
CREATE OR REPLACE FUNCTION public.can_receive_here()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT NOT EXISTS (SELECT 1 FROM erp_configurations
                        WHERE tenant_id::text = public.current_tenant_id() AND connection_status = 'active')
$$;
REVOKE ALL ON FUNCTION public.can_receive_here() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_receive_here() TO authenticated;

CREATE OR REPLACE FUNCTION public.receive_delivery(p_requisition uuid, p_qty numeric, p_expiry date DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_pr staged_prs%ROWTYPE;
    v_ordered numeric;
    v_promised int;
    v_actual int;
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

    IF p_qty > 0 THEN
        PERFORM insert_inventory_event_with_projection(jsonb_build_object(
            'tenant_id', v_pr.tenant_id, 'location_id', v_pr.store_id, 'material_id', v_pr.material_id,
            'event_type', 'GOODS_RECEIPT', 'quantity_delta', p_qty, 'unit_of_measure', v_pr.uom,
            'source_system', 'PWA', 'source_event_id', 'RECEIPT-' || v_pr.id, 'business_timestamp', now(),
            'reference_type', 'REQUISITION', 'reference_id', v_pr.id::text,
            'raw_payload', jsonb_build_object('sku', v_pr.sku, 'ordered', v_ordered),
            'metadata', jsonb_build_object('posted_by', auth.uid(), 'channel', 'receiving')));
        IF p_expiry IS NOT NULL THEN
            PERFORM record_batch_receipt(v_pr.tenant_id, v_pr.store_id, v_pr.material_id,
                ('RCV-' || left(v_pr.id::text, 8))::varchar, NULL, p_expiry, p_qty, v_pr.uom, 'RECEIPT-' || v_pr.id);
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
