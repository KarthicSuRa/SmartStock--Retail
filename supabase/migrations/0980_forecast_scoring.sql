-- 0980_forecast_scoring.sql
--
-- 1. Forecasts are rewritten daily, so the row for a past date holds a
--    one-day-ahead prediction. scored_* keeps the first prediction made 7 days
--    or less ahead, and that is what accuracy is measured on.
-- 2. The forecaster and the evaluator write the same forecast_accuracy row.
--    The evaluator now has its own columns, so neither replaces the other.

ALTER TABLE public.demand_forecasts
    ADD COLUMN IF NOT EXISTS scored_p10_qty NUMERIC,
    ADD COLUMN IF NOT EXISTS scored_p50_qty NUMERIC,
    ADD COLUMN IF NOT EXISTS scored_p90_qty NUMERIC;

CREATE OR REPLACE FUNCTION public.keep_scored_forecast()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
    IF NEW.scored_p50_qty IS NULL AND NEW.horizon_days <= 7 THEN
        NEW.scored_p10_qty := NEW.p10_qty;
        NEW.scored_p50_qty := NEW.p50_qty;
        NEW.scored_p90_qty := NEW.p90_qty;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_keep_scored_forecast ON public.demand_forecasts;
CREATE TRIGGER trg_keep_scored_forecast
    BEFORE INSERT OR UPDATE ON public.demand_forecasts
    FOR EACH ROW EXECUTE FUNCTION public.keep_scored_forecast();

ALTER TABLE public.forecast_accuracy
    ADD COLUMN IF NOT EXISTS live_status TEXT CHECK (live_status IN ('MEASURED', 'DRIFT')),
    ADD COLUMN IF NOT EXISTS live_sample_days INTEGER,
    ADD COLUMN IF NOT EXISTS live_note TEXT;
