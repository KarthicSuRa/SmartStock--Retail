-- =============================================================================
-- Migration 81: Quantile forecasts and honest accuracy metrics
--
-- WHY:
--   V1 stored only P50/P90. A single global uncertainty multiplier cannot be
--   verified as calibrated, and "P90 coverage" alone cannot tell you whether
--   the lower bound is too wide. This adds P10/P95, pinball loss, MASE, p10
--   coverage and interval width so calibration is measurable instead of assumed.
-- =============================================================================

ALTER TABLE demand_forecasts
    ADD COLUMN IF NOT EXISTS p10_qty DECIMAL(12,3),
    ADD COLUMN IF NOT EXISTS p95_qty DECIMAL(12,3),
    ADD COLUMN IF NOT EXISTS interval_calibration DECIMAL(8,4),
    ADD COLUMN IF NOT EXISTS is_cold_start BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'demand_forecasts_quantile_order'
    ) THEN
        ALTER TABLE demand_forecasts
            ADD CONSTRAINT demand_forecasts_quantile_order
            CHECK (
                p10_qty IS NULL OR p50_qty IS NULL OR p10_qty <= p50_qty
            ) NOT VALID;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'demand_forecasts_upper_order'
    ) THEN
        ALTER TABLE demand_forecasts
            ADD CONSTRAINT demand_forecasts_upper_order
            CHECK (
                p95_qty IS NULL OR p90_qty IS NULL OR p95_qty >= p90_qty
            ) NOT VALID;
    END IF;
END $$;

ALTER TABLE forecast_accuracy
    ADD COLUMN IF NOT EXISTS p10_coverage DECIMAL(5,4),
    ADD COLUMN IF NOT EXISTS pinball_loss DECIMAL(12,4),
    ADD COLUMN IF NOT EXISTS mase DECIMAL(10,4),
    ADD COLUMN IF NOT EXISTS interval_width DECIMAL(12,3),
    ADD COLUMN IF NOT EXISTS backtest_pinball_loss DECIMAL(12,4),
    ADD COLUMN IF NOT EXISTS backtest_mase DECIMAL(10,4);

COMMENT ON COLUMN demand_forecasts.p10_qty IS
    '10th-percentile demand. Used as the lower bound of the probabilistic band.';
COMMENT ON COLUMN demand_forecasts.p95_qty IS
    '95th-percentile demand. Optional extreme-service-level buffer.';
COMMENT ON COLUMN demand_forecasts.interval_calibration IS
    'Conformal calibration factor/offset applied to the interval, for auditability.';
COMMENT ON COLUMN forecast_accuracy.pinball_loss IS
    'Mean pinball (quantile) loss across P10/P50/P90. Lower is better.';
COMMENT ON COLUMN forecast_accuracy.p10_coverage IS
    'Share of actuals at or below P10. A calibrated P10 targets ~0.10.';
COMMENT ON COLUMN forecast_accuracy.mase IS
    'Mean absolute scaled error vs a seasonal-naive (lag-7) reference. <1 beats naive.';
