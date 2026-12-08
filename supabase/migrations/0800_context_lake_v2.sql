-- =============================================================================
-- Migration 80: Tenant-scoped, vintage-aware context lake (v2)
--
-- WHY:
--   Migrations 70-72 created `analytics.external_*` tables that no edge function
--   ever wrote to, and their store identifiers are VARCHAR while `stores.id` is
--   UUID. The live forecasting path only had a 5-day weather cache keyed by a
--   single forecast per date, which cannot support honest backtests or a lead
--   time longer than five days.
--
-- WHAT:
--   A tenant-scoped context lake that keeps EVERY forecast vintage so a model
--   can be trained and backtested on what was actually knowable at the time.
--   Providers write only facts (temperature, dates, event metadata). Commercial
--   uplift is always configured by a business user and defaults to neutral 1.0.
--
--   Legacy tables (`weather_cache`, `holiday_calendar`, `promotional_calendar`)
--   are left in place and remain readable by the planner for compatibility.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 0. STORE LOCATION COLUMNS
--
-- `19_velocity_and_forecast.sql` re-declared `stores` with these columns, but
-- it used CREATE TABLE IF NOT EXISTS after `15_erp_config.sql` had already
-- created the table, so the columns were never added on most databases. The
-- live contextual-sync and this lake both need them; make the migration
-- self-sufficient instead of depending on creation order.
-- ---------------------------------------------------------------------------
ALTER TABLE stores
    ADD COLUMN IF NOT EXISTS country_code CHAR(2) DEFAULT 'NL',
    ADD COLUMN IF NOT EXISTS region_code VARCHAR(10),
    ADD COLUMN IF NOT EXISTS lat DECIMAL(10,7),
    ADD COLUMN IF NOT EXISTS lng DECIMAL(10,7);

-- Backfill coordinates from the analytics dimension when it exists. The
-- dimension keys stores by SAP plant code, which is what `stores.sap_plant_code`
-- holds. Nothing is invented: unmatched stores stay NULL and weather is skipped
-- for them with an explicit warning.
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'analytics' AND table_name = 'dim_store'
    ) AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'analytics' AND table_name = 'dim_store' AND column_name = 'latitude'
    ) AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'analytics' AND table_name = 'dim_store' AND column_name = 'longitude'
    ) THEN
        UPDATE stores s
        SET
            lat = COALESCE(s.lat, ds.latitude),
            lng = COALESCE(s.lng, ds.longitude),
            region_code = COALESCE(NULLIF(s.region_code, ''), ds.region_code)
        FROM analytics.dim_store ds
        WHERE ds.tenant_id = s.tenant_id
          AND ds.store_id = s.sap_plant_code
          AND (s.lat IS NULL OR s.lng IS NULL OR s.region_code IS NULL OR s.region_code = '');
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_stores_country_region
    ON stores(tenant_id, country_code, region_code);

-- ---------------------------------------------------------------------------
-- 1. WEATHER: one row per (tenant, store, forecast date, vintage, provider)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS context_weather_daily (
    id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id                   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    store_id                    UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,

    forecast_date               DATE NOT NULL,
    -- When the provider issued this forecast. Never overwrite: vintages are
    -- what make point-in-time backtests honest.
    vintage_at                  TIMESTAMPTZ NOT NULL,
    provider                    VARCHAR(50) NOT NULL, -- OPEN_METEO, OPEN_METEO_ENSEMBLE, ERA5_ARCHIVE, OPENWEATHER
    is_observed                 BOOLEAN NOT NULL DEFAULT FALSE,

    temp_max_c                  NUMERIC(5,1),
    temp_min_c                  NUMERIC(5,1),
    temp_avg_c                  NUMERIC(5,1),
    apparent_temp_c             NUMERIC(5,1),
    humidity_pct                INTEGER,
    precipitation_mm            NUMERIC(6,1),
    precipitation_probability_pct INTEGER,
    snowfall_cm                 NUMERIC(5,1),
    wind_speed_kmh              NUMERIC(5,1),
    weather_code                INTEGER,
    -- Standard deviation across ensemble members; a probability signal rather
    -- than a point estimate.
    ensemble_spread_c           NUMERIC(5,2),

    raw                         JSONB,
    fetched_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    UNIQUE (tenant_id, store_id, forecast_date, vintage_at, provider)
);

CREATE INDEX IF NOT EXISTS idx_context_weather_lookup
    ON context_weather_daily(tenant_id, store_id, forecast_date DESC);
CREATE INDEX IF NOT EXISTS idx_context_weather_vintage
    ON context_weather_daily(tenant_id, store_id, vintage_at DESC);

COMMENT ON TABLE context_weather_daily IS
    'Point-in-time weather forecasts/observations. Never updated in place; a new vintage_at is a new row.';

-- ---------------------------------------------------------------------------
-- 2. CALENDAR: public holidays, school holidays, paydays and retail seasons
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS context_calendar_events (
    id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id                   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,

    event_type                  VARCHAR(30) NOT NULL CHECK (event_type IN (
        'PUBLIC_HOLIDAY', 'SCHOOL_HOLIDAY', 'PAYDAY', 'RETAIL_SEASON'
    )),
    scope_type                  VARCHAR(20) NOT NULL CHECK (scope_type IN (
        'NATIONAL', 'REGION', 'STORE'
    )),
    -- Country code for NATIONAL, region code for REGION, store UUID for STORE.
    scope_id                    VARCHAR(50) NOT NULL,

    event_name                  VARCHAR(200) NOT NULL,
    start_date                  DATE NOT NULL,
    end_date                    DATE NOT NULL,

    importance_weight           SMALLINT NOT NULL DEFAULT 1 CHECK (importance_weight BETWEEN 1 AND 5),
    -- A calendar provider supplies DATES, not commercial uplift. 1.0 means
    -- "no configured uplift"; the planner reports it as NONE rather than
    -- inventing a sales increase.
    sales_uplift_factor         NUMERIC(4,2) NOT NULL DEFAULT 1.0,
    is_store_closed             BOOLEAN NOT NULL DEFAULT FALSE,

    source                      VARCHAR(50) NOT NULL,
    source_event_id             VARCHAR(120),
    metadata                    JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CHECK (end_date >= start_date),
    UNIQUE (tenant_id, event_type, scope_type, scope_id, start_date, source)
);

CREATE INDEX IF NOT EXISTS idx_context_calendar_lookup
    ON context_calendar_events(tenant_id, start_date, end_date);
CREATE INDEX IF NOT EXISTS idx_context_calendar_scope
    ON context_calendar_events(tenant_id, scope_type, scope_id, start_date);

-- ---------------------------------------------------------------------------
-- 3. LOCAL EVENTS: stadiums, arenas, festivals near a store
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS context_local_events (
    id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id                   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    store_id                    UUID NOT NULL REFERENCES stores(id) ON DELETE CASCADE,

    event_name                  VARCHAR(200) NOT NULL,
    venue_name                  VARCHAR(150),
    distance_km                 NUMERIC(5,2),
    expected_attendance         INTEGER,
    category                    VARCHAR(50), -- SPORTS, CONCERT, FESTIVAL, CONVENTION
    -- Provider-normalised traffic impact (0..1). NOT a commercial uplift.
    impact_score                NUMERIC(4,2) NOT NULL DEFAULT 0,
    -- Business-configured sales uplift; neutral by default.
    sales_uplift_factor         NUMERIC(4,2) NOT NULL DEFAULT 1.0,

    start_time                  TIMESTAMPTZ NOT NULL,
    end_time                    TIMESTAMPTZ,
    source                      VARCHAR(50) NOT NULL,
    source_event_id             VARCHAR(120) NOT NULL,
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CHECK (impact_score >= 0 AND impact_score <= 1),
    UNIQUE (tenant_id, source, source_event_id)
);

CREATE INDEX IF NOT EXISTS idx_context_local_events_lookup
    ON context_local_events(tenant_id, store_id, start_time);

-- ---------------------------------------------------------------------------
-- 4. SOURCE HEALTH: freshness and coverage per provider
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS context_source_health (
    tenant_id                   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    source_name                 VARCHAR(60) NOT NULL,
    category                    VARCHAR(30) NOT NULL, -- WEATHER, CALENDAR, LOCAL_EVENTS

    status                      VARCHAR(20) NOT NULL DEFAULT 'HEALTHY'
        CHECK (status IN ('HEALTHY', 'DEGRADED', 'OFFLINE', 'NOT_CONFIGURED')),
    last_sync_at                TIMESTAMPTZ,
    last_success_at             TIMESTAMPTZ,
    rows_written                INTEGER NOT NULL DEFAULT 0,
    error_count_24h             INTEGER NOT NULL DEFAULT 0,
    last_error                  TEXT,
    freshness_sla_minutes       INTEGER NOT NULL DEFAULT 60,

    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, source_name)
);

-- ---------------------------------------------------------------------------
-- 5. RLS: service role only; user-facing reads go through edge functions.
-- ---------------------------------------------------------------------------
ALTER TABLE context_weather_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE context_calendar_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE context_local_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE context_source_health ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'context_weather_daily_service') THEN
        CREATE POLICY context_weather_daily_service ON context_weather_daily
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'context_calendar_events_service') THEN
        CREATE POLICY context_calendar_events_service ON context_calendar_events
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'context_local_events_service') THEN
        CREATE POLICY context_local_events_service ON context_local_events
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'context_source_health_service') THEN
        CREATE POLICY context_source_health_service ON context_source_health
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

COMMENT ON COLUMN context_calendar_events.sales_uplift_factor IS
    'Business-configured uplift. 1.0 = neutral; providers must never set this to a guessed value.';
COMMENT ON COLUMN context_local_events.sales_uplift_factor IS
    'Business-configured uplift for a local event. 1.0 = neutral.';
