-- Lets write-offs and approved counts done in the demo change its stock. Only
-- this one job runs for the demo tenant. remove.sql takes it away again.
SELECT cron.schedule('smartstock-demo-projection-worker', '* * * * *',
  $$select public.smartstock_invoke_function('projection-worker', 'de300000-0000-4000-8000-000000000001'::uuid,
      '{"tenant_id":"de300000-0000-4000-8000-000000000001"}'::jsonb)$$);
