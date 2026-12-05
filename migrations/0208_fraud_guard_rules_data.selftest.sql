-- 0208_fraud_guard_rules_data.selftest.sql
-- Self-rolling-back check of migration 0208. For a prod dry run, concatenate it after the migration with BEGIN;/COMMIT;
-- removed. Always ends by raising SELFTEST_OK 0208 (or a FAIL message), after a NOTICE with per-source evaluated/fails; nothing it does is kept
-- (the evaluators record events inside this transaction; the final exception rolls them back).
-- No nested BEGIN ... END blocks: the dry-run builder rejects any END; inside the self-test.
DO $selftest$
DECLARE
  v_src text;
  v_res jsonb;
  v_k text;
  v_out jsonb := '{}'::jsonb;
BEGIN
  FOREACH v_src IN ARRAY ARRAY['orders','shop_orders','api_orders','ussd_orders','ussd_shop_orders','hubtel_data_orders'] LOOP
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
    IF jsonb_typeof(v_res -> 'done') <> 'boolean' THEN RAISE EXCEPTION 'FAIL % done is not boolean', v_src; END IF;
    IF (v_res ->> 'evaluated')::int > 5 THEN RAISE EXCEPTION 'FAIL % exceeded the limit', v_src; END IF;
    v_out := v_out || jsonb_build_object(v_src, jsonb_build_object('evaluated', v_res -> 'evaluated', 'fails', v_res -> 'fails'));
  END LOOP;

  IF public.fraud_guard_min_tier('00000000-0000-4000-8000-000000000000'::uuid) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL min_tier of an unknown package should be NULL';
  END IF;

  -- buildRunString only accepts a literal final message (no % arguments), so the real counts go out as a NOTICE just before it.
  RAISE NOTICE 'SELFTEST_COUNTS 0208 %', v_out::text;
  RAISE EXCEPTION 'SELFTEST_OK 0208';
END
$selftest$;
