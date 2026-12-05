-- 0214_fraud_guard_bill_and_wa_shop_links.selftest.sql
-- Self-rolling-back check of migration 0214. For a prod dry run, concatenate it after the migration with BEGIN;/COMMIT;
-- removed. Always ends by raising SELFTEST_OK 0214 (or a FAIL message), after a NOTICE with the counts; nothing it does is kept.
-- No nested BEGIN ... END blocks: the dry-run builder rejects any END; inside the self-test.
DO $selftest$
DECLARE
  v_src text;
  v_res jsonb;
  v_k text;
  v_out jsonb := '{}'::jsonb;
BEGIN
  FOREACH v_src IN ARRAY ARRAY['hubtel_bill_orders','ussd_shop_orders'] LOOP
    IF to_regprocedure('public.fraud_guard_eval_' || v_src || '(timestamptz,text,int)') IS NULL THEN
      RAISE EXCEPTION 'FAIL function missing %', v_src;
    END IF;
    IF has_function_privilege('anon', 'public.fraud_guard_eval_' || v_src || '(timestamptz,text,int)', 'EXECUTE')
       OR has_function_privilege('authenticated', 'public.fraud_guard_eval_' || v_src || '(timestamptz,text,int)', 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL privileges %', v_src;
    END IF;
    IF NOT has_function_privilege('service_role', 'public.fraud_guard_eval_' || v_src || '(timestamptz,text,int)', 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL service_role %', v_src;
    END IF;
    EXECUTE format('SELECT public.fraud_guard_eval_%s(NULL, NULL, 5)', v_src) INTO v_res;
    FOREACH v_k IN ARRAY ARRAY['evaluated','fails','exempt','next_ts','next_id','done'] LOOP
      IF NOT (v_res ? v_k) THEN RAISE EXCEPTION 'FAIL % result missing key %', v_src, v_k; END IF;
    END LOOP;
    v_out := v_out || jsonb_build_object(v_src, jsonb_build_object('evaluated', v_res -> 'evaluated', 'fails', v_res -> 'fails'));
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'fraud_guard_eval_hubtel_bill_orders' AND prosrc ILIKE '%hubtel_transactions%') THEN
    RAISE EXCEPTION 'FAIL bill Hubtel link missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'fraud_guard_eval_ussd_shop_orders' AND prosrc ILIKE '%whatsapp_shop%') THEN
    RAISE EXCEPTION 'FAIL WhatsApp-shop unknown step missing';
  END IF;

  RAISE NOTICE 'SELFTEST_COUNTS 0214 %', v_out::text;
  RAISE EXCEPTION 'SELFTEST_OK 0214';
END $selftest$;
