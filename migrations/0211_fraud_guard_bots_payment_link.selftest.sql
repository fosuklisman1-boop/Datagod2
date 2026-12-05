-- 0211_fraud_guard_bots_payment_link.selftest.sql
-- Self-rolling-back check of migration 0211. For a prod dry run, concatenate it after the migration with BEGIN;/COMMIT;
-- removed. Always ends by raising SELFTEST_OK 0211 (or a FAIL message), after a NOTICE with the evaluated/fails counts; nothing it does is kept.
-- No nested BEGIN ... END blocks: the dry-run builder rejects any END; inside the self-test.
DO $selftest$
DECLARE
  v_res jsonb;
  v_k text;
BEGIN
  IF to_regprocedure('public.fraud_guard_eval_hubtel_data_orders(timestamptz,text,int)') IS NULL THEN
    RAISE EXCEPTION 'FAIL function missing';
  END IF;
  IF has_function_privilege('anon', 'public.fraud_guard_eval_hubtel_data_orders(timestamptz,text,int)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.fraud_guard_eval_hubtel_data_orders(timestamptz,text,int)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL privileges';
  END IF;
  IF NOT has_function_privilege('service_role', 'public.fraud_guard_eval_hubtel_data_orders(timestamptz,text,int)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL service_role';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'fraud_guard_eval_hubtel_data_orders' AND prosrc ILIKE '%hubtel_order_id%') THEN
    RAISE EXCEPTION 'FAIL the bot payment link is missing';
  END IF;

  SELECT public.fraud_guard_eval_hubtel_data_orders(NULL, NULL, 5) INTO v_res;
  FOREACH v_k IN ARRAY ARRAY['evaluated','fails','exempt','next_ts','next_id','done'] LOOP
    IF NOT (v_res ? v_k) THEN RAISE EXCEPTION 'FAIL result missing key %', v_k; END IF;
  END LOOP;

  RAISE NOTICE 'SELFTEST_COUNTS 0211 %', v_res::text;
  RAISE EXCEPTION 'SELFTEST_OK 0211';
END $selftest$;
