-- Removes what seed.sql created, and nothing else. Its write-off entries stay in
-- the ledger, which never deletes; no one can see them without the tenant. Demo
-- users lose their membership; delete their sign-ins under Authentication if no longer wanted.
DO $$
DECLARE
  t uuid := 'de300000-0000-4000-8000-000000000001';
  name text;
BEGIN
  IF to_regclass('cron.job') IS NOT NULL THEN
    PERFORM cron.unschedule(jobname) FROM cron.job WHERE jobname = 'smartstock-demo-projection-worker';
  END IF;
  FOREACH name IN ARRAY ARRAY['projection_queue', 'pos_transactions', 'pos_configurations', 'store_tasks', 'physical_counts', 'workflow_tasks',
    'operational_cases', 'vendor_lead_time_stats', 'lead_time_actuals', 'staged_prs', 'reorder_alerts', 'forecast_accuracy', 'sales_velocity',
    'reorder_config', 'inventory_batches', 'inventory_position', 'material_master', 'vendor_master',
    'stores', 'erp_configurations']
  LOOP
    EXECUTE format('DELETE FROM %I WHERE tenant_id = %L', name, t);
  END LOOP;
  DELETE FROM tenants WHERE id = t;
END $$;
