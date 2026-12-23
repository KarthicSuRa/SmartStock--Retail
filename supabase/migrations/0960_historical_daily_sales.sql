-- 0960_historical_daily_sales.sql
--
-- Daily sales from before a store went live on SmartStock, used only as demand
-- history. They are kept out of inventory_events so they can never move stock,
-- and can be corrected by importing the same day again.

CREATE TABLE IF NOT EXISTS public.historical_daily_sales (
    tenant_id      UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    store_id       UUID NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
    material_id    UUID NOT NULL REFERENCES public.material_master(id) ON DELETE CASCADE,
    sale_date      DATE NOT NULL,
    units_sold     NUMERIC(14,3) NOT NULL CHECK (units_sold >= 0),
    units_returned NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (units_returned >= 0),
    imported_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (tenant_id, store_id, material_id, sale_date)
);

-- Signed-in users may read their own tenant's rows; only the import function
-- (service role) writes.
ALTER TABLE public.historical_daily_sales ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.historical_daily_sales FROM anon, authenticated;
GRANT SELECT ON public.historical_daily_sales TO authenticated;

DROP POLICY IF EXISTS historical_daily_sales_tenant_read ON public.historical_daily_sales;
CREATE POLICY historical_daily_sales_tenant_read ON public.historical_daily_sales
    FOR SELECT TO authenticated
    USING (tenant_id::text = public.current_tenant_id());
