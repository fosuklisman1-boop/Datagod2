-- 0207_kuntanii_report_requests.selftest.sql
-- Self-rolling-back check of migration 0207. For a prod dry run, concatenate it after the migration with BEGIN;/COMMIT;
-- removed. Always ends by raising SELFTEST_OK 0207 (or a FAIL message), so nothing it does is kept.
-- No nested BEGIN ... END blocks (the dry-run builder rejects any END; inside the self-test), and no inserts: the real
-- shop_orders table has required columns, so everything is read from the catalog.
DO $selftest$
DECLARE
  v_defs text;
  v_default text;
BEGIN
  IF to_regclass('public.kuntanii_report_requests') IS NULL THEN RAISE EXCEPTION 'FAIL table missing'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND tablename='kuntanii_report_requests' AND indexname='kuntanii_report_requests_status_created_idx') THEN
    RAISE EXCEPTION 'FAIL index';
  END IF;

  -- One request per order, status check, FK with cascade.
  SELECT string_agg(pg_get_constraintdef(oid), ' | ') INTO v_defs
    FROM pg_constraint WHERE conrelid = 'public.kuntanii_report_requests'::regclass;
  IF v_defs NOT LIKE '%UNIQUE (shop_order_id)%' THEN RAISE EXCEPTION 'FAIL unique shop_order_id'; END IF;
  IF v_defs NOT LIKE '%pending%filed%dismissed%' THEN RAISE EXCEPTION 'FAIL status check'; END IF;
  IF v_defs NOT LIKE '%FOREIGN KEY (shop_order_id) REFERENCES%shop_orders(id)%ON DELETE CASCADE%' THEN RAISE EXCEPTION 'FAIL fk'; END IF;

  -- A new request defaults to pending.
  SELECT column_default INTO v_default FROM information_schema.columns
    WHERE table_schema='public' AND table_name='kuntanii_report_requests' AND column_name='status';
  IF v_default IS NULL OR v_default NOT LIKE '%pending%' THEN RAISE EXCEPTION 'FAIL default status'; END IF;

  -- RLS on, client roles have no access.
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.kuntanii_report_requests'::regclass) THEN RAISE EXCEPTION 'FAIL rls'; END IF;
  IF has_table_privilege('anon', 'public.kuntanii_report_requests', 'SELECT') OR has_table_privilege('authenticated', 'public.kuntanii_report_requests', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL privileges';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.kuntanii_report_requests', 'SELECT') THEN RAISE EXCEPTION 'FAIL service_role'; END IF;

  RAISE EXCEPTION 'SELFTEST_OK 0207';
END
$selftest$;
