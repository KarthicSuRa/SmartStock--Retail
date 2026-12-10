-- =============================================================================
-- 0920: Opening stock from SAP (Decision 0, docs/DECISIONS.md)
--
-- SmartStock sets an item's opening stock from SAP once. After that SAP never
-- overwrites the figure automatically.
--
-- The opening figure is an ordinary SAP_CHECKPOINT event, which the projection
-- worker applies as an absolute value. That is only safe for an item
-- SmartStock does not track yet, so the "is it tracked" test and the event
-- insert run in ONE transaction, serialised per (tenant, store, material):
-- a sale that arrives between a separate check and a separate insert could
-- otherwise be overwritten by the opening figure.
--
-- An item is TRACKED when any of these holds:
--   * inventory_events has any event for it (any type, any source) other than
--     its own opening event;
--   * inventory_position has a row with a checkpoint watermark, a last event,
--     or a non-zero figure (estimated, checkpoint, reserved or in transit).
-- Otherwise (no row, or an empty never-used row, and no events) it is untracked.
--
-- Idempotency: inventory_events is UNIQUE (tenant_id, source_system,
-- source_event_id) (uq_event_idempotency); the opening event uses
-- source_system 'SAP_OPENING_STOCK' and source_event_id 'opening:<store>:<material>',
-- so a repeated run can never create a second opening event.
--
-- Re-runnable.
-- =============================================================================

-- Supports the "any event for this item" lookup (the unique index leads with
-- tenant_id, source_system, so it cannot serve it).
CREATE INDEX IF NOT EXISTS idx_inventory_events_tenant_location_material
    ON inventory_events (tenant_id, location_id, material_id);

-- ---------------------------------------------------------------------------
-- 1. Which of these materials does SmartStock already track at the store?
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION opening_stock_tracked_materials(
    p_tenant    UUID,
    p_store     UUID,
    p_materials UUID[]
)
RETURNS UUID[]
LANGUAGE sql
STABLE
SET search_path = public
AS $$
    SELECT COALESCE(array_agg(DISTINCT m.material_id), ARRAY[]::UUID[])
    FROM unnest(p_materials) AS m(material_id)
    WHERE EXISTS (
            SELECT 1 FROM inventory_events e
            WHERE e.tenant_id = p_tenant
              AND e.location_id = p_store
              AND e.material_id = m.material_id
              AND NOT (e.source_system = 'SAP_OPENING_STOCK'
                       AND e.source_event_id = 'opening:' || p_store::text || ':' || m.material_id::text)
        )
       OR EXISTS (
            SELECT 1 FROM inventory_position p
            WHERE p.tenant_id = p_tenant
              AND p.location_id = p_store
              AND p.material_id = m.material_id
              AND (p.checkpoint_watermark IS NOT NULL
                   OR p.last_event_id IS NOT NULL
                   OR p.estimated_on_hand <> 0
                   OR p.erp_checkpoint_qty <> 0
                   OR p.reserved_qty <> 0
                   OR p.in_transit_qty <> 0)
        );
$$;

REVOKE ALL ON FUNCTION opening_stock_tracked_materials(UUID, UUID, UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION opening_stock_tracked_materials(UUID, UUID, UUID[]) TO service_role;

-- ---------------------------------------------------------------------------
-- 2. Insert the opening event (and its projection job) for an untracked item
-- ---------------------------------------------------------------------------
-- Returns 'CREATED', 'ALREADY_TRACKED' (SmartStock tracks it; nothing written)
-- or 'DUPLICATE' (its opening event exists already; nothing written).
CREATE OR REPLACE FUNCTION insert_opening_stock_event(
    p_tenant    UUID,
    p_store     UUID,
    p_material  UUID,
    p_qty       NUMERIC,
    p_uom       VARCHAR,
    p_raw       JSONB
)
RETURNS TEXT
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
    v_source_event_id TEXT := 'opening:' || p_store::text || ':' || p_material::text;
    v_now             TIMESTAMPTZ := clock_timestamp();
BEGIN
    IF p_qty IS NULL OR p_qty <= 0 THEN
        RAISE EXCEPTION 'Opening stock quantity must be above zero (got %)', p_qty;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM stores WHERE id = p_store AND tenant_id = p_tenant) THEN
        RAISE EXCEPTION 'Store % is not a store of tenant %', p_store, p_tenant;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM material_master WHERE id = p_material AND tenant_id = p_tenant) THEN
        RAISE EXCEPTION 'Material % is not in the material master of tenant %', p_material, p_tenant;
    END IF;

    -- Serialise with other opening loads of the same item. (Sales do not take
    -- this lock; the tracked test below sees any sale already committed, and a
    -- sale committed afterwards is queued after this event and applied on top.)
    PERFORM pg_advisory_xact_lock(hashtextextended(p_tenant::text || ':' || p_store::text || ':' || p_material::text, 0));

    IF EXISTS (
        SELECT 1 FROM inventory_events
        WHERE tenant_id = p_tenant AND source_system = 'SAP_OPENING_STOCK' AND source_event_id = v_source_event_id
    ) THEN
        RETURN 'DUPLICATE';
    END IF;

    IF p_material = ANY (opening_stock_tracked_materials(p_tenant, p_store, ARRAY[p_material])) THEN
        RETURN 'ALREADY_TRACKED';
    END IF;

    PERFORM insert_inventory_event_with_projection(jsonb_build_object(
        'tenant_id',          p_tenant,
        'location_id',        p_store,
        'material_id',        p_material,
        'event_type',         'SAP_CHECKPOINT',
        'quantity_delta',     p_qty,
        'unit_of_measure',    p_uom,
        'source_system',      'SAP_OPENING_STOCK',
        'source_event_id',    v_source_event_id,
        'business_timestamp', v_now,
        'reference_type',     'OPENING_STOCK',
        'reference_id',       v_source_event_id,
        'sequence_status',    'IN_ORDER',
        'schema_version',     '1.0',
        'raw_payload',        COALESCE(p_raw, '{}'::jsonb),
        'metadata',           jsonb_build_object('opening_stock', true)
    ));
    RETURN 'CREATED';
END;
$$;

REVOKE ALL ON FUNCTION insert_opening_stock_event(UUID, UUID, UUID, NUMERIC, VARCHAR, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION insert_opening_stock_event(UUID, UUID, UUID, NUMERIC, VARCHAR, JSONB) TO service_role;
