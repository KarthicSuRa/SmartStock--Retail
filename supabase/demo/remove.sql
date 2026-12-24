-- Removes everything seed.sql created, and nothing else.
DO $$
DECLARE t uuid := 'de300000-0000-4000-8000-000000000001';
BEGIN
  DELETE FROM inventory_events WHERE tenant_id = t;
  DELETE FROM inventory_position WHERE tenant_id = t;
  DELETE FROM material_master WHERE tenant_id = t;
  DELETE FROM stores WHERE tenant_id = t;
  DELETE FROM erp_configurations WHERE tenant_id = t;
  DELETE FROM tenants WHERE id = t;
END $$;
