-- Runs against a local database built from every migration (supabase test db).
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SET search_path = public, extensions;
SELECT plan(28);

INSERT INTO tenants (id, name) VALUES ('a0000000-0000-4000-8000-000000000001', 'Test');
INSERT INTO erp_configurations (id, tenant_id, erp_type, erp_name, base_url, auth_method, auth_config)
VALUES ('a0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'mock', 't', 'https://t.invalid', 'basic', '{}');
INSERT INTO stores (id, tenant_id, name, sap_plant_code, timezone) VALUES
  ('a0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-000000000001', 'A', 'TA01', 'Europe/Amsterdam'),
  ('a0000000-0000-4000-8000-00000000000b', 'a0000000-0000-4000-8000-000000000001', 'B', 'TB01', 'Europe/Amsterdam');
INSERT INTO material_master (id, tenant_id, sku, erp_material_number, erp_config_id, description, base_uom)
VALUES ('a0000000-0000-4000-8000-0000000000c1', 'a0000000-0000-4000-8000-000000000001', 'T1', 'T1', 'a0000000-0000-4000-8000-000000000002', 'Item', 'EA');
INSERT INTO inventory_position (tenant_id, location_id, material_id, sku, product_name, uom, estimated_on_hand, sellable_qty)
SELECT 'a0000000-0000-4000-8000-000000000001', id, 'a0000000-0000-4000-8000-0000000000c1', 'T1', 'Item', 'EA', 10, 10 FROM stores WHERE tenant_id = 'a0000000-0000-4000-8000-000000000001';

CREATE FUNCTION pg_temp.act_as(p_role text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', json_build_object('sub', 'a0000000-0000-4000-8000-0000000000f1', 'role', 'authenticated',
    'app_metadata', json_build_object('live_retail_claims', json_build_object(
      'tenant_id', 'a0000000-0000-4000-8000-000000000001', 'role', p_role, 'global_perms', json_build_object('view_all', p_role = 'auditor'),
      'stores', json_build_array(json_build_object('store_id', 'a0000000-0000-4000-8000-00000000000a', 'access_level', 'write')))))::text, true);
$$;

-- A sale of 2 rung up after an offline count, already applied to stock (10 -> 8 here already).
CREATE FUNCTION pg_temp.event(p_store text, p_type text, p_qty numeric, p_at timestamptz, p_status text, p_source text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  SELECT event_id INTO v FROM insert_inventory_event_with_projection(jsonb_build_object(
    'tenant_id', 'a0000000-0000-4000-8000-000000000001', 'location_id', p_store, 'material_id', 'a0000000-0000-4000-8000-0000000000c1',
    'event_type', p_type, 'quantity_delta', p_qty, 'source_system', p_source, 'source_event_id', gen_random_uuid()::text,
    'business_timestamp', p_at, 'raw_payload', '{"sku":"T1"}'::jsonb, 'metadata', '{"posted_by":"a0000000-0000-4000-8000-0000000000f1"}'::jsonb));
  UPDATE projection_queue SET status = p_status, applied_delta = CASE WHEN p_status = 'COMPLETED' THEN abs(p_qty) END WHERE event_id = v;
  RETURN v;
END $$;

SELECT pg_temp.event('a0000000-0000-4000-8000-00000000000a', 'SALE', -2, now() - interval '10 minutes', 'COMPLETED', 'POS');
SELECT is(expected_stock_at('a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-0000000000c1', now() - interval '1 hour'),
  12::numeric, 'a sale after the count is added back');
SELECT pg_temp.event('a0000000-0000-4000-8000-00000000000a', 'SALE', -3, now() - interval '2 hours', 'PENDING', 'POS');
SELECT is(expected_stock_at('a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-0000000000c1', now() - interval '1 hour'),
  9::numeric, 'a waiting sale from before the count is taken off');
INSERT INTO physical_counts (tenant_id, store_id, material_id, counted_at, physical_qty, system_qty)
VALUES ('a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-0000000000c1', now() - interval '1 hour', 9, 0);
SELECT is((SELECT variance FROM physical_counts WHERE tenant_id = 'a0000000-0000-4000-8000-000000000001'), 0::numeric, 'an offline count that was right shows no difference');

-- Opening hours: 08:00-22:00 Amsterdam, over a night in January.
SELECT is(open_time_between('{"1":["08:00","22:00"],"2":["08:00","22:00"]}'::jsonb, 'Europe/Amsterdam', '2026-01-05 20:00+01', '2026-01-06 09:00+01'),
  interval '3 hours', 'only opening time is counted');
SELECT is(open_time_between('{"1":null}'::jsonb, 'Europe/Amsterdam', '2026-01-05 00:00+01', '2026-01-05 23:00+01'), interval '0', 'closed days count nothing');

-- Undo and store limits.
CREATE TEMP TABLE w AS SELECT pg_temp.event('a0000000-0000-4000-8000-00000000000a', 'DAMAGE', -1, now(), 'COMPLETED', 'PWA') AS mine,
                              pg_temp.event('a0000000-0000-4000-8000-00000000000b', 'DAMAGE', -1, now(), 'COMPLETED', 'PWA') AS elsewhere;
DELETE FROM physical_counts WHERE tenant_id = 'a0000000-0000-4000-8000-000000000001';
GRANT SELECT ON w TO authenticated;

SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as('floor_staff');
SELECT is((SELECT count(*)::int FROM inventory_position), 1, 'floor staff see only their own store');
SELECT throws_ok(format('SELECT undo_write_off(%L)', (SELECT elsewhere FROM w)), '42501', NULL, 'cannot undo in another store');
SELECT throws_ok($$SELECT expected_stock_at(gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), now())$$, '42501', NULL, 'stock at a past moment is not callable');
SELECT pg_temp.act_as('auditor');
SELECT throws_ok(format('SELECT undo_write_off(%L)', (SELECT mine FROM w)), '42501', NULL, 'auditors cannot undo');
SELECT pg_temp.act_as('floor_staff');
SELECT is((undo_write_off((SELECT mine FROM w)) ->> 'returned')::numeric, 1::numeric, 'own write-off can be undone');
SELECT throws_ok(format('SELECT undo_write_off(%L)', (SELECT mine FROM w)), 'P0001', NULL, 'only once');
SELECT is((SELECT count(*)::int FROM alert_settings), 0, 'floor staff cannot read recipients');
SELECT throws_ok($$INSERT INTO alert_settings (tenant_id) VALUES ('a0000000-0000-4000-8000-000000000001')$$, '42501', NULL, 'nor add them');

-- Removing a person keeps their work.
RESET ROLE;
SELECT set_config('request.jwt.claims', '', true);
INSERT INTO auth.users (id) VALUES ('a0000000-0000-4000-8000-0000000000f9');
INSERT INTO physical_counts (tenant_id, store_id, material_id, counted_by, physical_qty, system_qty)
VALUES ('a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-00000000000b', 'a0000000-0000-4000-8000-0000000000c1', 'a0000000-0000-4000-8000-0000000000f9', 10, 0);
SELECT lives_ok($$DELETE FROM auth.users WHERE id = 'a0000000-0000-4000-8000-0000000000f9'$$, 'a person with a recorded count can be removed');
SELECT is((SELECT count(*)::int FROM physical_counts WHERE store_id = 'a0000000-0000-4000-8000-00000000000b' AND counted_by IS NULL), 1, 'their count stays');

-- Empty shelf and receiving, as floor staff of store A.
RESET ROLE;
SELECT set_config('request.jwt.claims', '', true);
INSERT INTO auth.users (id) VALUES ('a0000000-0000-4000-8000-0000000000f1');
INSERT INTO staged_prs (id, tenant_id, store_id, material_id, sku, qty_requested, qty_rounded, uom, fulfillment_method, status, raised_at)
VALUES ('a0000000-0000-4000-8000-0000000000d1', 'a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-0000000000c1', 'T1', 12, 12, 'EA', 'EXTERNAL_PR', 'raised_in_sap', now() - interval '2 days'),
       ('a0000000-0000-4000-8000-0000000000d2', 'a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-00000000000b', 'a0000000-0000-4000-8000-0000000000c1', 'T1', 12, 12, 'EA', 'EXTERNAL_PR', 'raised_in_sap', now());
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as('floor_staff');
SELECT is((report_empty_shelf('a0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-0000000000c1') ->> 'task_created')::boolean, true, 'an empty shelf makes a task');
SELECT is((report_empty_shelf('a0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-0000000000c1') ->> 'task_created')::boolean, false, 'only one');
SELECT throws_ok($$SELECT report_empty_shelf('a0000000-0000-4000-8000-00000000000b', 'a0000000-0000-4000-8000-0000000000c1')$$, '42501', NULL, 'not for another store');
SELECT is((SELECT count(*)::int FROM staged_prs WHERE status = 'raised_in_sap'), 1, 'floor staff see the deliveries due at their store');
SELECT throws_ok($$SELECT receive_delivery('a0000000-0000-4000-8000-0000000000d2', 12)$$, '42501', NULL, 'cannot receive for another store');
SELECT is((receive_delivery('a0000000-0000-4000-8000-0000000000d1', 10, current_date + 5) ->> 'short')::numeric, 2::numeric, 'a short delivery is booked');
SELECT throws_ok($$SELECT receive_delivery('a0000000-0000-4000-8000-0000000000d1', 10)$$, 'P0001', NULL, 'only once');
RESET ROLE;
SELECT is((SELECT count(*)::int FROM inventory_events WHERE source_event_id = 'RECEIPT-a0000000-0000-4000-8000-0000000000d1-0' AND quantity_delta = 10), 1, 'stock event for what arrived');

-- Undo the delivery, then receive it properly.
UPDATE projection_queue SET status = 'COMPLETED' WHERE event_id IN (SELECT id FROM inventory_events WHERE reference_id = 'a0000000-0000-4000-8000-0000000000d1');
CREATE TEMP TABLE rc AS SELECT id FROM inventory_events WHERE source_event_id = 'RECEIPT-a0000000-0000-4000-8000-0000000000d1-0';
GRANT SELECT ON rc TO authenticated;
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as('floor_staff');
SELECT is((undo_receipt((SELECT id FROM rc)) ->> 'removed')::numeric, 10::numeric, 'a delivery can be undone');
SELECT throws_ok(format('SELECT undo_receipt(%L)', (SELECT id FROM rc)), 'P0001', NULL, 'only once');
SELECT is((SELECT status::text FROM staged_prs WHERE id = 'a0000000-0000-4000-8000-0000000000d1'), 'raised_in_sap', 'the order is due again');
SELECT is((receive_delivery('a0000000-0000-4000-8000-0000000000d1', 12, current_date + 5) ->> 'short')::numeric, 0::numeric, 'and can be received again');
RESET ROLE;
SELECT is((SELECT remaining_qty::numeric FROM inventory_batches WHERE batch_number = 'RCV-a0000000' AND store_id = 'a0000000-0000-4000-8000-00000000000a'), 12::numeric, 'the dated batch holds only what was kept');

SELECT * FROM finish();
ROLLBACK;
