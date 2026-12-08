-- =============================================================================
-- 0840 — Planning on the live inventory position
--
-- 1. v_inventory_planning: one row per store × material from inventory_position
--    (the event-sourced stock), with latest velocity and planning parameters.
--    Replaces reads of the deprecated live_inventory_ledger, whose view
--    definition (0220) subtracted every store's sales from every store and
--    defaulted safety stock / reorder point to invented values (10 / 25).
-- 2. inventory_batches: created properly. 0246 failed on every Postgres
--    ("generation expression is not immutable": days_until_expiry used
--    CURRENT_DATE in a STORED column), so the table and the FEFO view were
--    never created from migrations.
-- 3. fefo_transfer_recommendations: days to expiry computed at query time,
--    latest velocity only (the old view joined every historical velocity row,
--    multiplying each batch), target stock from inventory_position, and value
--    left NULL when SAP supplied no price.
-- 4. apply_projection_event_v2: optimistic concurrency (expected projection
--    version) and persistence of SAP checkpoint watermarks.
--
-- Re-runnable.
-- =============================================================================

ALTER TABLE stores ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
-- Read by morning-brief; it never existed, so every brief run failed on the select.
ALTER TABLE stores
    ADD COLUMN IF NOT EXISTS timezone      TEXT,
    ADD COLUMN IF NOT EXISTS manager_name  TEXT,
    ADD COLUMN IF NOT EXISTS manager_phone TEXT;
COMMENT ON COLUMN stores.manager_phone IS 'E.164 number for the WhatsApp morning brief. NULL = brief not sent for this store.';
ALTER TABLE reorder_config ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- ---------------------------------------------------------------------------
-- 1. Planning view
-- ---------------------------------------------------------------------------
DROP VIEW IF EXISTS daily_count_recommendations;  -- depends on v_inventory_planning; rebuilt in section 5
DROP VIEW IF EXISTS v_inventory_planning;
CREATE VIEW v_inventory_planning WITH (security_invoker = true) AS
WITH latest_velocity AS (
    SELECT DISTINCT ON (tenant_id, store_id, material_id)
        tenant_id, store_id, material_id, forecast_velocity_daily, coefficient_of_variation, calculated_at
    FROM sales_velocity
    ORDER BY tenant_id, store_id, material_id, calculated_at DESC
),
latest_config AS (
    SELECT DISTINCT ON (tenant_id, store_id, material_id)
        tenant_id, store_id, material_id, fixed_safety_stock, fixed_reorder_point, lead_time_days
    FROM reorder_config
    ORDER BY tenant_id, store_id, material_id, updated_at DESC NULLS LAST, id
),
base AS (
    SELECT
        ip.tenant_id,
        ip.location_id                              AS store_id,
        s.name                                      AS store_name,
        s.sap_plant_code,
        ip.material_id,
        COALESCE(mm.sku, ip.sku)                    AS sku,
        COALESCE(mm.description, ip.product_name)   AS description,
        mm.ean_gtin,
        mm.material_group,
        mm.is_perishable,
        mm.shelf_life_days,
        ip.uom,
        ip.erp_checkpoint_qty                       AS sap_baseline_qty,
        ip.estimated_on_hand                        AS on_hand_qty,
        ip.reserved_qty,
        ip.in_transit_qty,
        ip.sellable_qty                             AS available_qty,
        mm.standard_price                           AS unit_cost,
        lv.forecast_velocity_daily,
        lv.coefficient_of_variation,
        lv.calculated_at                            AS velocity_calculated_at,
        -- NULLIF(..., 0): the material master defaults these to 0, which means "not set".
        COALESCE(lc.fixed_safety_stock, NULLIF(mm.safety_stock, 0))   AS safety_stock,
        COALESCE(lc.fixed_reorder_point, NULLIF(mm.reorder_point, 0)) AS reorder_point,
        COALESCE(lc.lead_time_days, 7)              AS lead_time_days,
        ip.confidence_score,
        ip.confidence_classification,
        ip.reconciliation_status,
        ip.last_event_at                            AS last_movement_at,
        ip.updated_at
    FROM inventory_position ip
    JOIN stores s ON s.id = ip.location_id
    LEFT JOIN material_master mm ON mm.id = ip.material_id AND mm.tenant_id = ip.tenant_id
    LEFT JOIN latest_velocity lv
        ON lv.tenant_id = ip.tenant_id AND lv.store_id = ip.location_id AND lv.material_id = ip.material_id
    LEFT JOIN latest_config lc
        ON lc.tenant_id = ip.tenant_id AND lc.store_id = ip.location_id AND lc.material_id = ip.material_id
)
SELECT
    base.*,
    -- Kept for consumers of the legacy ledger: stock available to sell.
    base.available_qty AS current_calculated_stock,
    CASE WHEN base.forecast_velocity_daily > 0
         THEN ROUND(base.available_qty / base.forecast_velocity_daily, 2)
    END AS runout_days,
    CASE
        WHEN base.available_qty <= 0
             AND (COALESCE(base.forecast_velocity_daily, 0) > 0 OR base.reorder_point IS NOT NULL)
            THEN 'CRITICAL_RISK'
        WHEN base.safety_stock IS NOT NULL AND base.available_qty <= base.safety_stock
            THEN 'CRITICAL_RISK'
        WHEN base.reorder_point IS NOT NULL AND base.available_qty <= base.reorder_point
            THEN 'REPLENISHMENT_NEEDED'
        WHEN base.forecast_velocity_daily > 0
             AND base.available_qty / base.forecast_velocity_daily <= base.lead_time_days
            THEN 'STOCKOUT_IMMINENT'
        ELSE 'HEALTHY'
    END AS stock_status
FROM base;

REVOKE ALL ON v_inventory_planning FROM anon;
GRANT SELECT ON v_inventory_planning TO authenticated, service_role;

COMMENT ON VIEW v_inventory_planning IS
  'Planning read-model over inventory_position. Thresholds are NULL when not configured; nothing is defaulted except lead time (7 days, as in reorder-engine).';

-- ---------------------------------------------------------------------------
-- 2. Batches
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory_batches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    store_id UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    material_id UUID NOT NULL REFERENCES material_master(id) ON DELETE CASCADE,
    batch_number VARCHAR(50) NOT NULL,
    manufacturing_date DATE,
    expiry_date DATE NOT NULL,
    initial_qty DECIMAL(12,3) NOT NULL,
    remaining_qty DECIMAL(12,3) NOT NULL,
    uom VARCHAR(10),
    status VARCHAR(20) DEFAULT 'active' CHECK (status IN ('active', 'transferred', 'written_off', 'sold')),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE (tenant_id, store_id, material_id, batch_number)
);
CREATE INDEX IF NOT EXISTS idx_batches_expiry ON inventory_batches(tenant_id, store_id, expiry_date) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_batches_material ON inventory_batches(tenant_id, material_id, expiry_date);

ALTER TABLE inventory_batches ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS batch_isolation ON inventory_batches;          -- relied on an unset GUC
DROP POLICY IF EXISTS inventory_batches_service_role ON inventory_batches;
DROP POLICY IF EXISTS inventory_batches_tenant ON inventory_batches;
CREATE POLICY inventory_batches_service_role ON inventory_batches
    FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY inventory_batches_tenant ON inventory_batches
    FOR ALL TO authenticated
    USING (tenant_id::text = public.current_tenant_id())
    WITH CHECK (tenant_id::text = public.current_tenant_id());

-- ---------------------------------------------------------------------------
-- 3. FEFO transfer recommendations
-- ---------------------------------------------------------------------------
DROP VIEW IF EXISTS fefo_transfer_recommendations;
CREATE VIEW fefo_transfer_recommendations WITH (security_invoker = true) AS
WITH latest_velocity AS (
    SELECT DISTINCT ON (tenant_id, store_id, material_id)
        tenant_id, store_id, material_id, forecast_velocity_daily
    FROM sales_velocity
    ORDER BY tenant_id, store_id, material_id, calculated_at DESC
),
batch_risk AS (
    SELECT
        ib.id                         AS batch_id,
        ib.tenant_id,
        ib.store_id                   AS source_store_id,
        s.name                        AS source_store_name,
        ib.material_id,
        mm.sku,
        mm.description,
        mm.standard_price,
        ib.batch_number,
        ib.expiry_date,
        ib.remaining_qty,
        (ib.expiry_date - CURRENT_DATE) AS days_until_expiry,
        COALESCE(sv.forecast_velocity_daily, 0) AS source_velocity,
        -- Units the source store will not sell before expiry at its own rate.
        GREATEST(0, ib.remaining_qty
                    - (ib.expiry_date - CURRENT_DATE) * COALESCE(sv.forecast_velocity_daily, 0)) AS excess_at_risk
    FROM inventory_batches ib
    JOIN material_master mm ON mm.id = ib.material_id
    JOIN stores s ON s.id = ib.store_id
    LEFT JOIN latest_velocity sv
        ON sv.tenant_id = ib.tenant_id AND sv.store_id = ib.store_id AND sv.material_id = ib.material_id
    WHERE ib.status = 'active'
      AND ib.remaining_qty > 0
      AND ib.expiry_date - CURRENT_DATE BETWEEN 1 AND 14   -- expiring today cannot be transferred
)
SELECT
    br.batch_id,
    br.tenant_id,
    br.source_store_id,
    br.source_store_name,
    br.material_id,
    br.sku,
    br.description,
    br.batch_number,
    br.expiry_date,
    br.remaining_qty,
    br.days_until_expiry,
    br.excess_at_risk,
    target.id                                  AS target_store_id,
    target.name                                AS target_store_name,
    tv.forecast_velocity_daily                 AS target_velocity,
    -- What the target can sell before expiry after its own sellable stock.
    GREATEST(0, br.days_until_expiry * COALESCE(tv.forecast_velocity_daily, 0)
                - COALESCE(tp.sellable_qty, 0)) AS target_absorption_capacity,
    LEAST(br.excess_at_risk,
          GREATEST(0, br.days_until_expiry * COALESCE(tv.forecast_velocity_daily, 0) - COALESCE(tp.sellable_qty, 0)),
          br.remaining_qty)                    AS suggested_transfer_qty,
    CASE WHEN br.days_until_expiry <= 3 THEN 'URGENT'
         WHEN br.days_until_expiry <= 7 THEN 'HIGH'
         ELSE 'MEDIUM' END                     AS priority,
    -- Per BATCH (repeated on each target row): sum it once per batch_id.
    br.excess_at_risk * br.standard_price      AS value_at_risk
FROM batch_risk br
JOIN stores target
    ON target.tenant_id = br.tenant_id
   AND target.id <> br.source_store_id
   AND target.is_active
LEFT JOIN latest_velocity tv
    ON tv.tenant_id = br.tenant_id AND tv.store_id = target.id AND tv.material_id = br.material_id
LEFT JOIN inventory_position tp
    ON tp.tenant_id = br.tenant_id AND tp.location_id = target.id AND tp.material_id = br.material_id
WHERE br.excess_at_risk > 0
  AND br.days_until_expiry * COALESCE(tv.forecast_velocity_daily, 0) - COALESCE(tp.sellable_qty, 0) > 0;

REVOKE ALL ON fefo_transfer_recommendations FROM anon;
GRANT SELECT ON fefo_transfer_recommendations TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. Projection application with optimistic concurrency
-- ---------------------------------------------------------------------------
-- Returns 'APPLIED', 'DUPLICATE' (event already projected) or 'CONFLICT'
-- (the position changed since the caller read it: re-read and retry).
CREATE OR REPLACE FUNCTION apply_projection_event_v2(
    p_event_id                    UUID,
    p_tenant_id                   UUID,
    p_location_id                 UUID,
    p_material_id                 UUID,
    p_expected_version            BIGINT,     -- NULL when the position did not exist
    p_sku                         VARCHAR,
    p_product_name                VARCHAR,
    p_uom                         VARCHAR,
    p_erp_checkpoint_qty          NUMERIC,
    p_estimated_on_hand           NUMERIC,
    p_sellable_qty                NUMERIC,
    p_reserved_qty                NUMERIC,
    p_in_transit_qty              NUMERIC,
    p_last_physical_count_qty     NUMERIC,
    p_last_physical_count_at      TIMESTAMPTZ,
    p_reconciliation_status       VARCHAR,
    p_business_timestamp          TIMESTAMPTZ,
    p_projection_version          BIGINT,
    p_checkpoint_watermark        TIMESTAMPTZ,
    p_checkpoint_source_watermarks JSONB
)
RETURNS TEXT
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_rows INTEGER;
BEGIN
    IF EXISTS (
        SELECT 1 FROM projection_applied_events
        WHERE event_id = p_event_id AND projection_name = 'inventory_position'
    ) THEN
        RETURN 'DUPLICATE';
    END IF;

    IF p_expected_version IS NULL THEN
        INSERT INTO inventory_position (
            tenant_id, location_id, material_id, sku, product_name, uom,
            erp_checkpoint_qty, estimated_on_hand, sellable_qty, reserved_qty, in_transit_qty,
            last_physical_count_qty, last_physical_count_at, reconciliation_status,
            last_event_id, last_event_at, projection_version,
            checkpoint_watermark, checkpoint_source_watermarks, updated_at
        ) VALUES (
            p_tenant_id, p_location_id, p_material_id, p_sku, p_product_name, COALESCE(p_uom, 'PC'),
            p_erp_checkpoint_qty, p_estimated_on_hand, p_sellable_qty, p_reserved_qty, p_in_transit_qty,
            p_last_physical_count_qty, p_last_physical_count_at, p_reconciliation_status,
            p_event_id, p_business_timestamp, p_projection_version,
            p_checkpoint_watermark, p_checkpoint_source_watermarks, NOW()
        )
        ON CONFLICT (tenant_id, location_id, material_id) DO NOTHING;
    ELSE
        UPDATE inventory_position SET
            erp_checkpoint_qty           = p_erp_checkpoint_qty,
            estimated_on_hand            = p_estimated_on_hand,
            sellable_qty                 = p_sellable_qty,
            reserved_qty                 = p_reserved_qty,
            in_transit_qty               = p_in_transit_qty,
            last_physical_count_qty      = p_last_physical_count_qty,
            last_physical_count_at       = p_last_physical_count_at,
            reconciliation_status        = p_reconciliation_status,
            last_event_id                = p_event_id,
            last_event_at                = GREATEST(last_event_at, p_business_timestamp),
            projection_version           = p_projection_version,
            checkpoint_watermark         = p_checkpoint_watermark,
            checkpoint_source_watermarks = p_checkpoint_source_watermarks,
            updated_at                   = NOW()
        WHERE tenant_id = p_tenant_id
          AND location_id = p_location_id
          AND material_id = p_material_id
          AND projection_version = p_expected_version;
    END IF;

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
        RETURN 'CONFLICT';
    END IF;

    INSERT INTO projection_applied_events (event_id, projection_name, projection_version, applied_at)
    VALUES (p_event_id, 'inventory_position', p_projection_version, NOW());
    RETURN 'APPLIED';
END;
$$;

REVOKE ALL ON FUNCTION apply_projection_event_v2(UUID, UUID, UUID, UUID, BIGINT, VARCHAR, VARCHAR, VARCHAR, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TIMESTAMPTZ, VARCHAR, TIMESTAMPTZ, BIGINT, TIMESTAMPTZ, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION apply_projection_event_v2(UUID, UUID, UUID, UUID, BIGINT, VARCHAR, VARCHAR, VARCHAR, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, TIMESTAMPTZ, VARCHAR, TIMESTAMPTZ, BIGINT, TIMESTAMPTZ, JSONB) TO service_role;

-- ---------------------------------------------------------------------------
-- 5. physical_counts RLS + daily_count_recommendations on the live position
-- ---------------------------------------------------------------------------
-- The 0245 policy keyed on current_setting('app.current_tenant'), which
-- PostgREST never sets, so client inserts and reads were always refused.
DROP POLICY IF EXISTS physical_count_isolation ON physical_counts;
DROP POLICY IF EXISTS physical_counts_tenant_select ON physical_counts;
DROP POLICY IF EXISTS physical_counts_tenant_insert ON physical_counts;
CREATE POLICY physical_counts_tenant_select ON physical_counts
    FOR SELECT TO authenticated USING (tenant_id::text = public.current_tenant_id());
-- Counts are append-only records of what was counted, by whom.
CREATE POLICY physical_counts_tenant_insert ON physical_counts
    FOR INSERT TO authenticated
    WITH CHECK (tenant_id::text = public.current_tenant_id() AND counted_by = auth.uid());

-- Last count = the later of a recorded physical count and a count applied to
-- the position through an approved count task (inventory_position). Built on
-- v_inventory_planning instead of the retired live_inventory_ledger.
DROP VIEW IF EXISTS daily_count_recommendations;
CREATE VIEW daily_count_recommendations WITH (security_invoker = true) AS
WITH last_count AS (
    SELECT DISTINCT ON (tenant_id, store_id, material_id)
        tenant_id, store_id, material_id, counted_at, variance_pct
    FROM physical_counts
    ORDER BY tenant_id, store_id, material_id, counted_at DESC
),
sku_metrics AS (
    SELECT
        vp.tenant_id,
        vp.store_id,
        vp.material_id,
        vp.sku,
        vp.description,
        vp.available_qty                                                     AS current_calculated_stock,
        vp.stock_status,
        COALESCE(vp.forecast_velocity_daily, 0) * COALESCE(vp.unit_cost, 0) * 30 AS monthly_velocity_value,
        GREATEST(lc.counted_at, ip.last_physical_count_at)                   AS last_counted_at,
        COALESCE(ABS(lc.variance_pct), 0)                                    AS last_variance_abs_pct
    FROM v_inventory_planning vp
    JOIN stores s ON s.id = vp.store_id AND s.is_active
    JOIN inventory_position ip
        ON ip.tenant_id = vp.tenant_id AND ip.location_id = vp.store_id AND ip.material_id = vp.material_id
    LEFT JOIN last_count lc
        ON lc.tenant_id = vp.tenant_id AND lc.store_id = vp.store_id AND lc.material_id = vp.material_id
),
classified AS (
    SELECT
        m.*,
        -- NULL = never counted (shown as such, not as 999 days).
        FLOOR(EXTRACT(EPOCH FROM (NOW() - m.last_counted_at)) / 86400)::INT  AS days_since_last_count,
        CASE
            WHEN m.monthly_velocity_value > 1000 THEN 'A'
            WHEN m.monthly_velocity_value > 200  THEN 'B'
            ELSE 'C'
        END AS abc_class
    FROM sku_metrics m
),
scored AS (
    SELECT
        c.*,
        CASE
            WHEN c.last_variance_abs_pct > 10                                              THEN 'COUNT_TODAY'
            WHEN c.stock_status = 'CRITICAL_RISK'                                          THEN 'COUNT_TODAY'
            WHEN c.abc_class = 'A' AND COALESCE(c.days_since_last_count, 9999) > 7         THEN 'COUNT_TODAY'
            WHEN c.abc_class = 'B' AND COALESCE(c.days_since_last_count, 9999) > 14        THEN 'COUNT_TODAY'
            WHEN COALESCE(c.days_since_last_count, 9999) > 30                              THEN 'COUNT_THIS_WEEK'
            ELSE 'HEALTHY'
        END AS recommendation,
        CASE
            WHEN c.abc_class = 'A' AND COALESCE(c.days_since_last_count, 9999) > 7  THEN 100
            WHEN c.last_variance_abs_pct > 10                                       THEN 90
            WHEN c.stock_status = 'CRITICAL_RISK'                                   THEN 85
            WHEN c.abc_class = 'B' AND COALESCE(c.days_since_last_count, 9999) > 14 THEN 80
            WHEN COALESCE(c.days_since_last_count, 9999) > 30                       THEN 60
            ELSE GREATEST(0, 50 - COALESCE(c.days_since_last_count, 0) / 2)
        END AS priority_score
    FROM classified c
)
SELECT
    tenant_id, store_id, material_id, sku, description, current_calculated_stock,
    monthly_velocity_value, last_counted_at, days_since_last_count, last_variance_abs_pct,
    abc_class, priority_score, recommendation
FROM scored
-- Zero-stock items are still worth counting when they sell (ghost stock-outs).
WHERE current_calculated_stock > 0 OR stock_status = 'CRITICAL_RISK';

REVOKE ALL ON daily_count_recommendations FROM anon;
GRANT SELECT ON daily_count_recommendations TO authenticated, service_role;
