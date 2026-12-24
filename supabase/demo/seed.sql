-- DEMO DATA. A separate tenant ("SmartStock Demo") with invented figures, so
-- nothing here mixes with real data.
--   supabase db query --linked -f supabase/demo/seed.sql
-- Run it again to refresh the dates: the demo data is replaced, the demo
-- tenant and its users stay. remove.sql takes everything away.
-- Sign-in: invite a user with the header x-tenant-id set to the tenant id below.
DO $$
DECLARE
  t   uuid := 'de300000-0000-4000-8000-000000000001';
  erp uuid := 'de300000-0000-4000-8000-000000000002';
  s record; p record;
  mat uuid; ven uuid; alert uuid; pr uuid; pos uuid;
  stock numeric; rop numeric; safety numeric; k int; d int;
BEGIN
  INSERT INTO tenants (id, name) VALUES (t, 'SmartStock Demo') ON CONFLICT (id) DO NOTHING;

  -- Start from empty, so that a second run does not double anything.
  DELETE FROM pos_transactions WHERE tenant_id = t;
  DELETE FROM pos_configurations WHERE tenant_id = t;
  DELETE FROM store_tasks WHERE tenant_id = t;
  DELETE FROM physical_counts WHERE tenant_id = t;
  DELETE FROM workflow_tasks WHERE tenant_id = t;
  DELETE FROM operational_cases WHERE tenant_id = t;
  DELETE FROM vendor_lead_time_stats WHERE tenant_id = t;
  DELETE FROM lead_time_actuals WHERE tenant_id = t;
  DELETE FROM staged_prs WHERE tenant_id = t;
  DELETE FROM reorder_alerts WHERE tenant_id = t;
  DELETE FROM forecast_accuracy WHERE tenant_id = t;
  DELETE FROM sales_velocity WHERE tenant_id = t;
  DELETE FROM reorder_config WHERE tenant_id = t;
  DELETE FROM inventory_batches WHERE tenant_id = t;
  DELETE FROM inventory_position WHERE tenant_id = t;
  DELETE FROM material_master WHERE tenant_id = t;
  DELETE FROM vendor_master WHERE tenant_id = t;
  DELETE FROM stores WHERE tenant_id = t;
  DELETE FROM erp_configurations WHERE tenant_id = t;

  INSERT INTO erp_configurations (id, tenant_id, erp_type, erp_name, base_url, auth_method, auth_config, connection_status)
  VALUES (erp, t, 'mock', 'Demo (not connected)', 'https://demo.invalid', 'basic', '{}', 'inactive');
  INSERT INTO stores (id, tenant_id, name, sap_plant_code, country_code, timezone) VALUES
    ('de300000-0000-4000-8000-000000000011', t, 'DEMO Utrecht', 'D001', 'NL', 'Europe/Amsterdam'),
    ('de300000-0000-4000-8000-000000000012', t, 'DEMO Eindhoven', 'D002', 'NL', 'Europe/Amsterdam');
  INSERT INTO vendor_master (id, tenant_id, erp_config_id, vendor_code, vendor_name, country_code, currency) VALUES
    ('de300000-0000-4000-8000-000000000021', t, erp, 'DEMO-V1', 'Demo Fresh Wholesale', 'NL', 'EUR'),
    ('de300000-0000-4000-8000-000000000022', t, erp, 'DEMO-V2', 'Demo Dry Goods', 'NL', 'EUR');
  -- Inactive tills: they only carry the sales history, and are never "silent".
  INSERT INTO pos_configurations (id, tenant_id, store_id, pos_type, pos_name, webhook_secret, is_active, activation_mode)
  SELECT ('de300000-0000-4000-8000-0000000000' || right(sap_plant_code, 1) || '1')::uuid, t, id, 'webhook_cloud', 'Demo till ' || sap_plant_code,
         md5(gen_random_uuid()::text), false, 'DISABLED' FROM stores WHERE tenant_id = t;

  -- n, sku, name, group, price, sold per day, days of stock (Utrecht, Eindhoven), supplier, shelf life
  FOR p IN SELECT * FROM (VALUES
      (1, 'DEMO-MILK',    'Whole milk 1 L',           'DAIRY',   1.19, 24, 1.0, 4.0, 1, 8),
      (2, 'DEMO-BREAD',   'Sourdough loaf',           'BAKERY',  3.49, 12, 0.5, 2.0, 1, 3),
      (3, 'DEMO-EGGS',    'Eggs, 10 pack',            'DAIRY',   2.99,  9, 5.0, 1.5, 1, 28),
      (4, 'DEMO-COFFEE',  'Espresso beans 500 g',     'DRY',     6.49,  4, 9.0, 12.0, 2, 365),
      (5, 'DEMO-PASTA',   'Spaghetti 500 g',          'DRY',     1.09, 11, 14.0, 8.0, 2, 720),
      (6, 'DEMO-WATER',   'Sparkling water 6-pack',   'DRINKS',  2.49, 10, 0.0, 7.0, 2, 365),
      (7, 'DEMO-YOGHURT', 'Greek yoghurt 450 g',      'DAIRY',   2.29,  7, 1.0, 9.0, 1, 21),
      (8, 'DEMO-BANANA',  'Bananas, per kg',          'PRODUCE', 1.59, 18, 3.0, 3.0, 1, 7),
      (9, 'DEMO-TOMATO',  'Vine tomatoes, per kg',    'PRODUCE', 2.79,  8, 2.0, 5.0, 1, 7),
      (10, 'DEMO-OAT',     'Oat drink barista 1 L',    'DRY',     1.99,  6, 2.5, 10.0, 2, 180),
      (11, 'DEMO-JUICE',   'Orange juice 1 L',         'DRINKS',  1.89,  9, 8.0, 0.0, 2, 30),
      (12, 'DEMO-CHOC',    'Dark chocolate 100 g',     'DRY',     1.79,  5, 20.0, 25.0, 2, 365)
    ) v(n, sku, descr, grp, price, daily, days1, days2, supplier, shelf)
  LOOP
    mat := ('de300000-0000-4000-8000-0000000001' || lpad(p.n::text, 2, '0'))::uuid;
    ven := ('de300000-0000-4000-8000-00000000002' || p.supplier)::uuid;
    INSERT INTO material_master (id, tenant_id, sku, erp_material_number, erp_config_id, description, material_group, base_uom, standard_price, is_perishable, shelf_life_days)
    VALUES (mat, t, p.sku, p.sku, erp, p.descr, p.grp, 'EA', p.price, p.shelf <= 30, p.shelf);

    FOR s IN SELECT id, sap_plant_code FROM stores WHERE tenant_id = t ORDER BY sap_plant_code LOOP
      k := right(s.sap_plant_code, 1)::int;
      stock := round(p.daily * CASE k WHEN 1 THEN p.days1 ELSE p.days2 END);
      safety := p.daily;
      rop := p.daily * 3;
      INSERT INTO inventory_position (tenant_id, location_id, material_id, sku, product_name, uom, estimated_on_hand, sellable_qty, in_transit_qty, confidence_score, confidence_classification)
      VALUES (t, s.id, mat, p.sku, p.descr, 'EA', stock, stock, CASE WHEN stock <= rop AND p.n % 2 = 0 THEN p.daily * 4 ELSE 0 END,
              CASE WHEN (p.n + k) % 7 = 0 THEN 62 ELSE 94 END, CASE WHEN (p.n + k) % 7 = 0 THEN 'MEDIUM' ELSE 'HIGH' END);
      INSERT INTO reorder_config (tenant_id, store_id, material_id, service_level_pct, review_period_days, lead_time_days, fixed_safety_stock, fixed_reorder_point, preferred_vendor_id)
      VALUES (t, s.id, mat, 95, 1, p.supplier + 1, safety, rop, ven);
      INSERT INTO sales_velocity (tenant_id, store_id, material_id, period_start, period_end, period_days, base_velocity_daily, adjusted_velocity_daily, forecast_velocity_daily, data_points, coefficient_of_variation)
      VALUES (t, s.id, mat, current_date - 28, current_date, 28, p.daily, p.daily, p.daily, 28, 0.25);

      FOR d IN 1..4 LOOP
        INSERT INTO forecast_accuracy (tenant_id, store_id, material_id, forecast_date, evaluation_date, forecasted_velocity, actual_velocity, wape, bias, sample_days, status, live_status, live_sample_days, measured_at)
        VALUES (t, s.id, mat, current_date - 7 * d - 7, current_date - 7 * d, p.daily, p.daily * (1 + ((p.n + d) % 5 - 2) * 0.07),
                0.12 + ((p.n * d + k) % 9) * 0.02, (((p.n + d) % 5) - 2) * 0.03, 7, 'MEASURED', 'MEASURED', 7, now() - (7 * d || ' days')::interval);
      END LOOP;

      -- A month of write-offs, more of the fresh items. The ledger never deletes,
      -- so a later run only adds the days since the last one.
      INSERT INTO inventory_events (tenant_id, location_id, material_id, event_type, quantity_delta, unit_of_measure,
                                    source_system, source_event_id, business_timestamp, raw_payload)
      SELECT t, s.id, mat, 'DAMAGE', -(1 + (g + p.n) % 3), 'EA', 'MOCK', 'demo-' || s.sap_plant_code || '-' || p.sku || '-' || to_char(current_date - g, 'YYYYMMDD'),
             now() - (g || ' days')::interval, jsonb_build_object('sku', p.sku, 'reason', CASE WHEN p.shelf <= 30 THEN 'Expired' ELSE 'Damaged packaging' END)
        FROM generate_series(1, 28, CASE WHEN p.shelf <= 8 THEN 2 WHEN p.shelf <= 30 THEN 4 ELSE 13 END) g
       WHERE NOT EXISTS (SELECT 1 FROM inventory_events e WHERE e.tenant_id = t AND e.location_id = s.id AND e.material_id = mat
                            AND e.business_timestamp >= current_date - g);

      -- Dated stock for the expiry screen.
      IF p.shelf <= 30 AND stock > 0 THEN
        INSERT INTO inventory_batches (tenant_id, store_id, material_id, batch_number, expiry_date, initial_qty, remaining_qty, uom)
        VALUES (t, s.id, mat, p.sku || '-A' || k, current_date + CASE p.sku WHEN 'DEMO-MILK' THEN 2 WHEN 'DEMO-BREAD' THEN 1 WHEN 'DEMO-EGGS' THEN 12 WHEN 'DEMO-YOGHURT' THEN 2 WHEN 'DEMO-JUICE' THEN 2 WHEN 'DEMO-BANANA' THEN 3 ELSE 6 END, ceil(stock / 2), ceil(stock / 2), 'EA'),
               (t, s.id, mat, p.sku || '-B' || k, current_date + p.shelf, floor(stock / 2), floor(stock / 2), 'EA');
      END IF;

      -- Low items: an alert, a case, and for some a requisition.
      IF stock <= rop THEN
        alert := gen_random_uuid();
        pr := NULL;
        INSERT INTO reorder_alerts (id, tenant_id, store_id, material_id, alert_type, severity, current_stock, uom, safety_stock, reorder_point, runout_days, recommended_qty, recommended_vendor_id, recommended_method, status, generated_at)
        VALUES (alert, t, s.id, mat, CASE WHEN stock <= safety THEN 'CRITICAL_RISK' ELSE 'REPLENISHMENT_NEEDED' END,
                CASE WHEN stock <= safety THEN 'critical' ELSE 'medium' END, stock, 'EA', safety, rop, round(stock / p.daily, 1), p.daily * 6, ven, 'PR', 'open', now() - (p.n || ' hours')::interval);
        IF (p.n + k) % 2 = 0 THEN
          INSERT INTO staged_prs (tenant_id, store_id, material_id, vendor_id, sku, description, qty_requested, qty_rounded, uom, estimated_unit_price, fulfillment_method, status, alert_id, urgency_reason, created_at)
          VALUES (t, s.id, mat, ven, p.sku, p.descr, p.daily * 6, p.daily * 6, 'EA', round(p.price * 0.6, 2), 'EXTERNAL_PR', 'manager_review', alert, 'Below reorder point', now() - ((p.n - 1) || ' hours')::interval)
          RETURNING id INTO pr;
          UPDATE reorder_alerts SET status = 'staged', staged_pr_id = pr WHERE id = alert;
        END IF;
        INSERT INTO operational_cases (tenant_id, case_type, severity, status, location_id, material_id, sku, confidence, financial_exposure, detected_at, due_at, recommended_action)
        VALUES (t, 'STOCKOUT_RISK', CASE WHEN stock <= safety THEN 'CRITICAL' ELSE 'MEDIUM' END, 'OPEN', s.id, mat, p.sku, 90, round(p.daily * 3 * p.price, 2),
                now() - (p.n || ' hours')::interval, now() + interval '1 day',
                jsonb_build_object('action', 'REORDER', 'reason', format('%s in stock, reorder point %s.', stock, rop)));
      END IF;

      -- Requisitions raised in earlier weeks, and how those deliveries arrived.
      FOR d IN 1..3 LOOP
        IF (p.n + d + k) % 3 = 0 THEN
          alert := gen_random_uuid();
          INSERT INTO reorder_alerts (id, tenant_id, store_id, material_id, alert_type, severity, current_stock, uom, status, generated_at)
          VALUES (alert, t, s.id, mat, 'REPLENISHMENT_NEEDED', 'medium', rop, 'EA', 'executed', now() - (7 * d || ' days')::interval);
          INSERT INTO staged_prs (tenant_id, store_id, material_id, vendor_id, sku, description, qty_requested, qty_rounded, uom, estimated_unit_price, fulfillment_method, status, alert_id, created_at, raised_at, sap_reference)
          VALUES (t, s.id, mat, ven, p.sku, p.descr, p.daily * 6, p.daily * 6, 'EA', round(p.price * 0.6, 2), 'EXTERNAL_PR', 'completed', alert,
                  now() - (7 * d || ' days')::interval + interval '3 hours', now() - (7 * d || ' days')::interval + interval '5 hours', 'DEMO-' || p.n || d || k);
          INSERT INTO lead_time_actuals (tenant_id, material_id, vendor_id, store_id, qty_ordered, order_submitted_at, vendor_promised_date, actual_delivery_date, promised_lead_days, actual_lead_days, drift_days, created_at)
          VALUES (t, mat, ven, s.id, p.daily * 6, now() - (7 * d || ' days')::interval, current_date - 7 * d + 2,
                  current_date - 7 * d + 2 + CASE WHEN p.supplier = 2 AND d = 2 THEN 2 ELSE 0 END, 2,
                  CASE WHEN p.supplier = 2 AND d = 2 THEN 4 ELSE 2 END, CASE WHEN p.supplier = 2 AND d = 2 THEN 2 ELSE 0 END, now() - (7 * d - 3 || ' days')::interval);
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  INSERT INTO operational_cases (tenant_id, case_type, severity, status, location_id, material_id, sku, confidence, financial_exposure, detected_at, due_at, recommended_action)
  SELECT t, 'EXPIRY_RISK', 'HIGH', 'OPEN', b.store_id, b.material_id, m.sku, 90, round(b.remaining_qty * m.standard_price, 2), now() - interval '3 hours', b.expiry_date,
         jsonb_build_object('action', 'MARKDOWN_OR_TRANSFER', 'reason', format('%s units of batch %s expire on %s.', trim_scale(b.remaining_qty), b.batch_number, to_char(b.expiry_date, 'DD Mon')))
    FROM inventory_batches b JOIN material_master m ON m.id = b.material_id
   WHERE b.tenant_id = t AND b.expiry_date <= current_date + 2;

  -- Two deliveries due in each store, to try the receiving screen.
  INSERT INTO staged_prs (tenant_id, store_id, material_id, vendor_id, sku, description, qty_requested, qty_rounded, uom, estimated_unit_price, fulfillment_method, status, created_at, raised_at, sap_reference)
  SELECT t, s2.id, m.id, l.vendor, m.sku, m.description, 24, 24, 'EA', round(m.standard_price * 0.6, 2), 'EXTERNAL_PR', 'raised_in_sap',
         now() - interval '2 days', now() - interval '2 days', 'DEMO-DUE-' || right(m.sku, 4)
    FROM stores s2
    CROSS JOIN (VALUES ('DEMO-COFFEE', 'de300000-0000-4000-8000-000000000022'::uuid), ('DEMO-OAT', 'de300000-0000-4000-8000-000000000022'::uuid)) l(sku, vendor)
    JOIN material_master m ON m.tenant_id = t AND m.sku = l.sku
   WHERE s2.tenant_id = t;

  -- Sales: 30 days of receipts per store.
  FOR s IN SELECT id, sap_plant_code FROM stores WHERE tenant_id = t LOOP
    SELECT id INTO pos FROM pos_configurations WHERE store_id = s.id;
    INSERT INTO pos_transactions (tenant_id, store_id, pos_config_id, transaction_id, state, currency, subtotal, tax_total, grand_total, completed_at, transaction_type)
    SELECT t, s.id, pos, 'DEMO-' || s.sap_plant_code || '-' || g || '-' || n, 'COMPLETED', 'EUR',
           round((8 + (g * 7 + n * 3) % 23)::numeric, 2), round(((8 + (g * 7 + n * 3) % 23) * 0.09)::numeric, 2),
           round(((8 + (g * 7 + n * 3) % 23) * 1.09)::numeric, 2), now() - (g || ' days')::interval - (n * 17 || ' minutes')::interval, 'SALE'
      FROM generate_series(0, 29) g, generate_series(1, 20) n;

    -- A few counts; a difference opens a case that waits for approval.
    INSERT INTO physical_counts (tenant_id, store_id, material_id, counted_at, physical_qty, system_qty, count_method)
    SELECT t, s.id, ip.material_id, now() - interval '2 hours',
           ip.estimated_on_hand - CASE WHEN ip.sku IN ('DEMO-COFFEE', 'DEMO-CHOC') THEN 3 ELSE 0 END, 0, 'manual'
      FROM inventory_position ip WHERE ip.location_id = s.id AND ip.sku IN ('DEMO-COFFEE', 'DEMO-CHOC', 'DEMO-PASTA', 'DEMO-EGGS');

    INSERT INTO store_tasks (tenant_id, plant_code, title, task_type, priority, status, task_date, completed_at, created_source) VALUES
      (t, s.sap_plant_code, 'Face up the dairy shelf', 'replenish', 'high', 'open', current_date, NULL, 'manual'),
      (t, s.sap_plant_code, 'Check bakery dates', 'other', 'medium', 'in_progress', current_date, NULL, 'manual'),
      (t, s.sap_plant_code, 'Clean the produce display', 'cleaning', 'low', 'done', current_date, now(), 'manual');
  END LOOP;
END $$;
