-- 0940_close_remaining_access_gaps.sql
--
-- Follow-up to 0820_security_hardening, which scoped table and view access by
-- tenant. What it did not cover:
--
--   1. Materialized views cannot have row-level security, and the three summary
--      views were still selectable with the publishable key, across tenants.
--      Only Edge Functions (service role) read them.
--   2. `anon` still held table privileges, leaving RLS as the only barrier.
--   3. Anonymous telemetry inserts could claim any tenant_id.
--   4. Two trigger functions added later were still executable by everyone.

-- 1. Summary views: server only
REVOKE ALL ON public.mv_protected_revenue  FROM anon, authenticated;
REVOKE ALL ON public.mv_vendor_scorecards  FROM anon, authenticated;
REVOKE ALL ON public.mv_store_health       FROM anon, authenticated;

-- 2. anon needs one thing only: inserting telemetry from /api/perf
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
GRANT INSERT ON public.app_performance_metrics TO anon;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;

-- 3. Telemetry may be untenanted (what the app sends) or the caller's own tenant
DROP POLICY IF EXISTS app_perf_metrics_insert ON public.app_performance_metrics;
CREATE POLICY app_perf_metrics_insert ON public.app_performance_metrics
    FOR INSERT TO anon, authenticated
    WITH CHECK (tenant_id IS NULL OR tenant_id::text = public.current_tenant_id());

-- 4. Triggers still fire: EXECUTE is not checked when a trigger runs
REVOKE ALL ON FUNCTION public.physical_count_expected() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.physical_count_to_case()  FROM PUBLIC, anon, authenticated;
