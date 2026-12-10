-- =============================================================================
-- 0900: Batch backfill from SAP, goods-receipt reversals, nightly schedule
--
-- Decision 4 (docs/DECISIONS.md): stock that has no batch record.
--
-- 1. sync_batch_from_sap(): creates the inventory_batches row for a batch SAP
--    holds and SmartStock does not know. It NEVER changes an existing row, so
--    quantities SmartStock already tracks are left alone and running the sync
--    twice creates no duplicates.
-- 2. close_batches_not_in_sap(): marks active batches that SAP no longer holds
--    as 'sold', but only batches created at least a day ago, so a receipt that
--    is still in flight is not closed.
-- 3. record_batch_reversal(): a goods-receipt reversal (movement 102) reduces
--    the batch it reverses, at most to zero, once per goods-receipt line. It is
--    recorded in the same ledger as receipts (inventory_batch_receipts, with a
--    negative quantity), so fetching the same SAP document again changes nothing.
--    Returns 'NO_BATCH' (and records nothing, so a later run can retry) when
--    SmartStock has no batch to reduce.
-- 4. smartstock_enable_schedules(): same as 0830 plus the nightly batch-stock
--    sync. Nothing is scheduled by this migration.
--
-- Re-runnable.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. Backfill: create missing batch rows only
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sync_batch_from_sap(
    p_tenant        UUID,
    p_store         UUID,
    p_material      UUID,
    p_batch         VARCHAR,
    p_manufacturing DATE,
    p_expiry        DATE,
    p_qty           NUMERIC,
    p_uom           VARCHAR
)
RETURNS TEXT
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_rows INTEGER;
BEGIN
    IF p_qty IS NULL OR p_qty <= 0 THEN
        RAISE EXCEPTION 'SAP batch quantity must be positive (got %)', p_qty;
    END IF;
    IF p_expiry IS NULL OR COALESCE(p_batch, '') = '' THEN
        RAISE EXCEPTION 'A batch needs a batch number and an expiry date';
    END IF;

    INSERT INTO inventory_batches (
        tenant_id, store_id, material_id, batch_number,
        manufacturing_date, expiry_date, initial_qty, remaining_qty, uom, status
    ) VALUES (
        p_tenant, p_store, p_material, p_batch,
        p_manufacturing, p_expiry, p_qty, p_qty, p_uom, 'active'
    )
    ON CONFLICT (tenant_id, store_id, material_id, batch_number) DO NOTHING;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN CASE WHEN v_rows = 1 THEN 'CREATED' ELSE 'EXISTS' END;
END;
$$;

REVOKE ALL ON FUNCTION sync_batch_from_sap(UUID, UUID, UUID, VARCHAR, DATE, DATE, NUMERIC, VARCHAR) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION sync_batch_from_sap(UUID, UUID, UUID, VARCHAR, DATE, DATE, NUMERIC, VARCHAR) TO service_role;

-- ---------------------------------------------------------------------------
-- 2. Close batches SAP no longer holds
--    p_materials[i] / p_batches[i] are the (material, batch) pairs SAP still
--    holds in any stock type for this store's plant. Returns the number closed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION close_batches_not_in_sap(
    p_tenant    UUID,
    p_store     UUID,
    p_materials UUID[],
    p_batches   TEXT[]
)
RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_closed INTEGER;
BEGIN
    IF COALESCE(array_length(p_materials, 1), 0) <> COALESCE(array_length(p_batches, 1), 0) THEN
        RAISE EXCEPTION 'p_materials and p_batches must have the same length';
    END IF;
    IF COALESCE(array_length(p_materials, 1), 0) = 0 THEN
        -- An empty SAP answer is never taken as "SAP holds nothing".
        RAISE EXCEPTION 'Refusing to close batches against an empty SAP batch list';
    END IF;

    UPDATE inventory_batches ib
    SET status = 'sold', remaining_qty = 0  -- SAP no longer holds it: nothing left to sell or expire
    WHERE ib.tenant_id = p_tenant
      AND ib.store_id = p_store
      AND ib.status = 'active'
      AND ib.created_at <= NOW() - INTERVAL '1 day'
      AND NOT EXISTS (
          SELECT 1
          FROM unnest(p_materials, p_batches) AS held(material_id, batch_number)
          WHERE held.material_id = ib.material_id
            AND held.batch_number = ib.batch_number
      );
    GET DIAGNOSTICS v_closed = ROW_COUNT;
    RETURN v_closed;
END;
$$;

REVOKE ALL ON FUNCTION close_batches_not_in_sap(UUID, UUID, UUID[], TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION close_batches_not_in_sap(UUID, UUID, UUID[], TEXT[]) TO service_role;

-- ---------------------------------------------------------------------------
-- 3. Goods-receipt reversal (movement 102)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_batch_reversal(
    p_tenant   UUID,
    p_store    UUID,
    p_material UUID,
    p_batch    VARCHAR,
    p_qty      NUMERIC,
    p_gr_id    TEXT
)
RETURNS TEXT     -- 'REVERSED', 'DUPLICATE' or 'NO_BATCH'
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_qty  NUMERIC := ABS(COALESCE(p_qty, 0));
    v_id   UUID;
    v_rows INTEGER;
BEGIN
    IF v_qty <= 0 THEN
        RAISE EXCEPTION 'Batch reversal quantity must be non-zero (got %)', p_qty;
    END IF;
    IF COALESCE(p_batch, '') = '' THEN
        RAISE EXCEPTION 'A batch reversal needs a batch number';
    END IF;

    -- Lock the batch first so two concurrent runs serialise on it.
    SELECT id INTO v_id
    FROM inventory_batches
    WHERE tenant_id = p_tenant AND store_id = p_store
      AND material_id = p_material AND batch_number = p_batch
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN 'NO_BATCH';
    END IF;

    INSERT INTO inventory_batch_receipts (tenant_id, gr_id, store_id, material_id, batch_number, quantity)
    VALUES (p_tenant, p_gr_id, p_store, p_material, p_batch, -v_qty)
    ON CONFLICT (tenant_id, gr_id) DO NOTHING;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
        RETURN 'DUPLICATE';
    END IF;

    UPDATE inventory_batches
    SET remaining_qty = GREATEST(remaining_qty - v_qty, 0),
        initial_qty   = GREATEST(initial_qty - v_qty, 0),
        status        = CASE WHEN remaining_qty - v_qty <= 0 AND status = 'active' THEN 'sold' ELSE status END
    WHERE id = v_id;
    RETURN 'REVERSED';
END;
$$;

REVOKE ALL ON FUNCTION record_batch_reversal(UUID, UUID, UUID, VARCHAR, NUMERIC, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION record_batch_reversal(UUID, UUID, UUID, VARCHAR, NUMERIC, TEXT) TO service_role;

-- ---------------------------------------------------------------------------
-- 4. Nightly schedule (same function as 0830 plus the batch-stock sync)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.smartstock_enable_schedules(p_tenant_id UUID)
RETURNS SETOF TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_job RECORD;
BEGIN
    FOR v_job IN
        SELECT * FROM (VALUES
            -- name,                            cron,           function,                body
            ('smartstock-erp-master-sync',      '*/30 * * * *', 'erp-master-sync',       '{"mode":"delta"}'),
            ('smartstock-erp-goods-receipt',    '15 * * * *',   'erp-goods-receipt',     '{}'),
            ('smartstock-erp-reconciliation',   '30 2 * * *',   'erp-reconciliation',    '{}'),
            ('smartstock-erp-batch-stock-sync', '50 2 * * *',   'erp-batch-stock-sync',  '{}'),
            ('smartstock-projection-worker',    '* * * * *',    'projection-worker',     '{}'),
            ('smartstock-case-engine',          '*/5 * * * *',  'case-engine',           '{}'),
            ('smartstock-confidence-engine',    '*/15 * * * *', 'confidence-engine',     '{}'),
            ('smartstock-analytics-refresh',    '10 * * * *',   'analytics-refresh',     '{}')
        ) AS j(name, schedule, fn, body)
    LOOP
        PERFORM cron.schedule(
            v_job.name,
            v_job.schedule,
            format(
                'select public.smartstock_invoke_function(%L, %L::uuid, %L::jsonb || jsonb_build_object(''tenant_id'', %L))',
                v_job.fn, p_tenant_id, v_job.body, p_tenant_id
            )
        );
        RETURN NEXT v_job.name;
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.smartstock_enable_schedules(UUID) FROM PUBLIC, anon, authenticated;
