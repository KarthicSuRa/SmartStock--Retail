-- =============================================================================
-- 0880: Batches filled from SAP goods receipts, first-expiry-first-out depletion
--
-- inventory_batches (0840) was never filled, so expiry cases, the FEFO screen
-- and the morning-brief expiry list were always empty.
--
-- 1. inventory_batch_receipts: one row per SAP goods-receipt line that carried
--    a batch. It makes record_batch_receipt() idempotent per receipt line:
--    fetching the same SAP document again never adds its quantity twice, while
--    a second delivery of the same batch (a different document) does add.
-- 2. record_batch_receipt(): adds a received batch to inventory_batches.
--    (tenant_id, store_id, material_id, batch_number) is already unique (0840).
-- 3. inventory_batch_consumptions + consume_batches_fefo(): reduces
--    remaining_qty, earliest expiry first, for a sale or write-off. Keyed by
--    the inventory event id, so the same event is never consumed twice.
--
-- The caller is projection-worker, after it has applied a SALE, DAMAGE or
-- EXPIRY event. Returns are not credited back to a batch (the batch is
-- unknown). The reconciliation explanation (returns, stock in transit) is
-- computed by the reconciliation functions and stored in the existing
-- inventory_reconciliations.explanation column, so it needs no schema change.
--
-- Re-runnable.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. Receipt ledger
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_batch_receipts (
    tenant_id     UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    gr_id         TEXT NOT NULL,   -- SAP material document / year / item
    store_id      UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    material_id   UUID NOT NULL REFERENCES material_master(id) ON DELETE CASCADE,
    batch_number  VARCHAR(50) NOT NULL,
    quantity      DECIMAL(12,3) NOT NULL,
    recorded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, gr_id)
);

ALTER TABLE inventory_batch_receipts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS inventory_batch_receipts_service_role ON inventory_batch_receipts;
DROP POLICY IF EXISTS inventory_batch_receipts_tenant_read ON inventory_batch_receipts;
CREATE POLICY inventory_batch_receipts_service_role ON inventory_batch_receipts
    FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY inventory_batch_receipts_tenant_read ON inventory_batch_receipts
    FOR SELECT TO authenticated USING (tenant_id::text = public.current_tenant_id());

-- ---------------------------------------------------------------------------
-- 2. Record a received batch
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_batch_receipt(
    p_tenant        UUID,
    p_store         UUID,
    p_material      UUID,
    p_batch         VARCHAR,
    p_manufacturing DATE,
    p_expiry        DATE,
    p_qty           NUMERIC,
    p_uom           VARCHAR,
    p_gr_id         TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_rows INTEGER;
BEGIN
    IF p_qty IS NULL OR p_qty <= 0 THEN
        RAISE EXCEPTION 'Batch receipt quantity must be positive (got %)', p_qty;
    END IF;
    IF p_expiry IS NULL OR COALESCE(p_batch, '') = '' THEN
        RAISE EXCEPTION 'A batch receipt needs a batch number and an expiry date';
    END IF;

    INSERT INTO inventory_batch_receipts (tenant_id, gr_id, store_id, material_id, batch_number, quantity)
    VALUES (p_tenant, p_gr_id, p_store, p_material, p_batch, p_qty)
    ON CONFLICT (tenant_id, gr_id) DO NOTHING;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
        RETURN 'DUPLICATE';
    END IF;

    INSERT INTO inventory_batches (
        tenant_id, store_id, material_id, batch_number,
        manufacturing_date, expiry_date, initial_qty, remaining_qty, uom, status
    ) VALUES (
        p_tenant, p_store, p_material, p_batch,
        p_manufacturing, p_expiry, p_qty, p_qty, p_uom, 'active'
    )
    ON CONFLICT (tenant_id, store_id, material_id, batch_number) DO UPDATE SET
        initial_qty        = inventory_batches.initial_qty + EXCLUDED.initial_qty,
        remaining_qty      = inventory_batches.remaining_qty + EXCLUDED.remaining_qty,
        -- One batch has one expiry in SAP; the latest receipt is authoritative.
        expiry_date        = EXCLUDED.expiry_date,
        manufacturing_date = COALESCE(EXCLUDED.manufacturing_date, inventory_batches.manufacturing_date),
        uom                = COALESCE(EXCLUDED.uom, inventory_batches.uom),
        status             = CASE WHEN inventory_batches.status = 'sold' THEN 'active' ELSE inventory_batches.status END;
    RETURN 'RECORDED';
END;
$$;

REVOKE ALL ON FUNCTION record_batch_receipt(UUID, UUID, UUID, VARCHAR, DATE, DATE, NUMERIC, VARCHAR, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION record_batch_receipt(UUID, UUID, UUID, VARCHAR, DATE, DATE, NUMERIC, VARCHAR, TEXT) TO service_role;

-- ---------------------------------------------------------------------------
-- 3. First-expiry-first-out depletion
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_batch_consumptions (
    event_id        UUID PRIMARY KEY REFERENCES inventory_events(id) ON DELETE CASCADE,
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    store_id        UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    material_id     UUID NOT NULL REFERENCES material_master(id) ON DELETE CASCADE,
    qty_requested   DECIMAL(12,3) NOT NULL,
    -- Part of the request that active batches could cover. The rest is stock
    -- SmartStock holds but has no batch record for (not every item is batch-managed).
    qty_consumed    DECIMAL(12,3) NOT NULL,
    consumed_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE inventory_batch_consumptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS inventory_batch_consumptions_service_role ON inventory_batch_consumptions;
DROP POLICY IF EXISTS inventory_batch_consumptions_tenant_read ON inventory_batch_consumptions;
CREATE POLICY inventory_batch_consumptions_service_role ON inventory_batch_consumptions
    FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY inventory_batch_consumptions_tenant_read ON inventory_batch_consumptions
    FOR SELECT TO authenticated USING (tenant_id::text = public.current_tenant_id());

-- Hook choice: projection-worker calls this after it applies a SALE, DAMAGE or
-- EXPIRY event, not a trigger on inventory_events. The worker is the one place
-- that has already decided the event is valid (not a duplicate, not quarantined
-- or invalid) and has a retry loop, so a failure here is retried with the queue
-- item. p_event_id makes the call idempotent: a retry, or a DUPLICATE answer from
-- apply_projection_event_v2, finds the consumption row and changes nothing.
-- Without p_event_id the call is not idempotent; use it only for one-off fixes.
CREATE OR REPLACE FUNCTION consume_batches_fefo(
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
    END LOOP;

    IF p_event_id IS NOT NULL THEN
        UPDATE inventory_batch_consumptions
        SET qty_consumed = v_requested - v_need
        WHERE event_id = p_event_id;
    END IF;
    RETURN v_requested - v_need;
END;
$$;

REVOKE ALL ON FUNCTION consume_batches_fefo(UUID, UUID, UUID, NUMERIC, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION consume_batches_fefo(UUID, UUID, UUID, NUMERIC, UUID) TO service_role;
