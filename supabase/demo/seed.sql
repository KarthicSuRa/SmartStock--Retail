-- DEMO DATA. A separate tenant ("SmartStock Demo") with invented figures, so
-- nothing here mixes with real data. Run again after remove.sql to reset.
--   supabase db query --linked -f supabase/demo/seed.sql
-- Sign-in: invite a user with the header x-tenant-id set to the tenant id below.
DO $$
DECLARE
  t   uuid := 'de300000-0000-4000-8000-000000000001';
  erp uuid := 'de300000-0000-4000-8000-000000000002';
  s record; p record;
BEGIN
  IF EXISTS (SELECT 1 FROM tenants WHERE id = t) THEN
    RAISE EXCEPTION 'The demo tenant already exists. Run remove.sql first.';
  END IF;
  INSERT INTO tenants (id, name) VALUES (t, 'SmartStock Demo');
  INSERT INTO erp_configurations (id, tenant_id, erp_type, erp_name, base_url, auth_method, auth_config, connection_status)
  VALUES (erp, t, 'mock', 'Demo (not connected)', 'https://demo.invalid', 'basic', '{}', 'inactive');
  INSERT INTO stores (id, tenant_id, name, sap_plant_code, country_code, timezone) VALUES
    ('de300000-0000-4000-8000-000000000011', t, 'DEMO Utrecht', 'D001', 'NL', 'Europe/Amsterdam'),
    ('de300000-0000-4000-8000-000000000012', t, 'DEMO Eindhoven', 'D002', 'NL', 'Europe/Amsterdam');

  FOR p IN SELECT * FROM (VALUES
      (1, 'DEMO-MILK', 'Whole milk 1 L', 1.19, 48), (2, 'DEMO-BREAD', 'Sourdough loaf', 3.49, 14),
      (3, 'DEMO-EGGS', 'Eggs, 10 pack', 2.99, 30), (4, 'DEMO-COFFEE', 'Espresso beans 500 g', 6.49, 22),
      (5, 'DEMO-PASTA', 'Spaghetti 500 g', 1.09, 60), (6, 'DEMO-WATER', 'Sparkling water 6-pack', 2.49, 0)
    ) v(n, sku, descr, price, stock)
  LOOP
    INSERT INTO material_master (id, tenant_id, sku, erp_material_number, erp_config_id, description, base_uom, standard_price)
    VALUES (('de300000-0000-4000-8000-0000000001' || lpad(p.n::text, 2, '0'))::uuid, t, p.sku, p.sku, erp, p.descr, 'EA', p.price);
    FOR s IN SELECT id, sap_plant_code FROM stores WHERE tenant_id = t LOOP
      INSERT INTO inventory_position (tenant_id, location_id, material_id, sku, product_name, uom, estimated_on_hand, sellable_qty)
      VALUES (t, s.id, ('de300000-0000-4000-8000-0000000001' || lpad(p.n::text, 2, '0'))::uuid, p.sku, p.descr, 'EA', p.stock, p.stock);
      -- A month of write-offs, more of the fresh items.
      INSERT INTO inventory_events (tenant_id, location_id, material_id, event_type, quantity_delta, unit_of_measure,
                                    source_system, source_event_id, business_timestamp, raw_payload)
      SELECT t, s.id, ('de300000-0000-4000-8000-0000000001' || lpad(p.n::text, 2, '0'))::uuid, 'DAMAGE', -(1 + (d + p.n) % 3), 'EA',
             'MOCK', 'demo-' || s.sap_plant_code || '-' || p.sku || '-' || d, now() - (d || ' days')::interval,
             jsonb_build_object('sku', p.sku, 'reason', 'Expired')
        FROM generate_series(1, 28, CASE WHEN p.n <= 3 THEN 2 ELSE 9 END) d;
    END LOOP;
  END LOOP;
END $$;
