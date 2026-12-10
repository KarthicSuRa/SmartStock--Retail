-- ============================================================
-- Migration 02: Predictive Brain — SKU Velocity & Replenishment
-- Project: SAP LiveRetail Replenishment Engine
-- Created: 2026-06-11
-- ============================================================

-- ------------------------------------------------------------
-- 1. Performance Index on pos_sales_events.created_at
--    Ensures trailing-7-day window queries stay sub-second.
-- ------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_pos_sales_events_created_at
  ON public.pos_sales_events (created_at DESC);

-- ------------------------------------------------------------
-- 2. Security Barrier View: v_sku_velocity_metrics
--    Calculates a high-precision daily_velocity per SKU using
--    a trailing 7-day sales window. Falls back to 1.0 for
--    SKUs with zero sales history to prevent division-by-zero.
-- ------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_sku_velocity_metrics
  WITH (security_barrier = true)
AS
WITH sales_lines AS (
  SELECT
    p.created_at,
    (x->>'sku')::VARCHAR AS sku,
    (x->>'quantity')::INTEGER AS quantity_sold
  FROM public.pos_sales_events p,
  LATERAL jsonb_array_elements(p.raw_payload->'items') AS x
)
SELECT
  sku,
  -- Sum of units sold over the last 7 trailing days
  COALESCE(
    SUM(quantity_sold) FILTER (
      WHERE created_at >= (NOW() - INTERVAL '7 days')
    ),
    0
  ) AS units_sold_7d,

  -- High-precision daily velocity: total_7d / 7
  -- Fallback: if no sales history exists → default to 1.0 to
  -- prevent division-by-zero and avoid false "safe" signals.
  CASE
    WHEN COALESCE(
      SUM(quantity_sold) FILTER (
        WHERE created_at >= (NOW() - INTERVAL '7 days')
      ),
      0
    ) = 0
    THEN 1.0::NUMERIC(10, 6)
    ELSE (
      SUM(quantity_sold) FILTER (
        WHERE created_at >= (NOW() - INTERVAL '7 days')
      )::NUMERIC(10, 6) / 7.0
    )
  END AS daily_velocity,

  MAX(created_at) AS last_sale_at
FROM sales_lines
GROUP BY sku;

-- Grant read access to the authenticated role and anon
GRANT SELECT ON public.v_sku_velocity_metrics TO authenticated;
GRANT SELECT ON public.v_sku_velocity_metrics TO anon;
-- ------------------------------------------------------------
-- 3. v_replenishment_alerts is created in 0070_multi_echelon_plants.sql.
--    It was defined here originally, but it joins tables that are only
--    created in 0040 and 0050 (erp_open_inbound_orders,
--    pending_replenishments, erp_purchase_info_records), so the migration
--    chain could not run on an empty database.
-- ------------------------------------------------------------
