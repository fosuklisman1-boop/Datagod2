-- 0210_fraud_guard_rules_credits.selftest.sql
-- Self-rolling-back check of migration 0210. For a prod dry run, concatenate it after the migration with BEGIN;/COMMIT;
-- removed. Always ends by raising SELFTEST_OK 0210 (or a FAIL message), after a NOTICE with the evaluated/fails counts; nothing it does is kept
-- (the evaluators record events inside this transaction; the final exception rolls them back).
-- The role evaluator also stamps evaluated_at on real rows here, and that is undone with everything else.
-- No nested BEGIN ... END blocks: the dry-run builder rejects any END; inside the self-test.
DO $selftest$
DECLARE
  v_sig text;
  v_res jsonb;
  v_k text;
  v_out jsonb := '{}'::jsonb;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY['fraud_guard_eval_credits(timestamptz,text,int)', 'fraud_guard_eval_roles(int)', 'fraud_guard_order_status(text,uuid)'] LOOP
    IF to_regprocedure('public.' || v_sig) IS NULL THEN
      RAISE EXCEPTION 'FAIL function missing %', v_sig;
    END IF;
    IF has_function_privilege('anon', 'public.' || v_sig, 'EXECUTE') OR has_function_privilege('authenticated', 'public.' || v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL privileges %', v_sig;
    END IF;
    IF NOT has_function_privilege('service_role', 'public.' || v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL service_role %', v_sig;
    END IF;
  END LOOP;

  SELECT public.fraud_guard_eval_credits(NULL, NULL, 5) INTO v_res;
  FOREACH v_k IN ARRAY ARRAY['evaluated','fails','exempt','next_ts','next_id','done'] LOOP
    IF NOT (v_res ? v_k) THEN RAISE EXCEPTION 'FAIL credits result missing key %', v_k; END IF;
  END LOOP;
  IF jsonb_typeof(v_res -> 'done') <> 'boolean' THEN RAISE EXCEPTION 'FAIL credits done is not boolean'; END IF;
  IF (v_res ->> 'evaluated')::int > 5 THEN RAISE EXCEPTION 'FAIL credits exceeded the limit'; END IF;
  v_out := v_out || jsonb_build_object('credits', jsonb_build_object('evaluated', v_res -> 'evaluated', 'fails', v_res -> 'fails'));

  SELECT public.fraud_guard_eval_roles(5) INTO v_res;
  FOREACH v_k IN ARRAY ARRAY['evaluated','fails','done'] LOOP
    IF NOT (v_res ? v_k) THEN RAISE EXCEPTION 'FAIL roles result missing key %', v_k; END IF;
  END LOOP;
  IF (v_res ->> 'evaluated')::int > 5 THEN RAISE EXCEPTION 'FAIL roles exceeded the limit'; END IF;
  v_out := v_out || jsonb_build_object('roles', jsonb_build_object('evaluated', v_res -> 'evaluated', 'fails', v_res -> 'fails'));

  -- buildRunString only accepts a literal final message (no % arguments), so the real counts go out as a NOTICE just before it.
  RAISE NOTICE 'SELFTEST_COUNTS 0210 %', v_out::text;
  RAISE EXCEPTION 'SELFTEST_OK 0210';
END
$selftest$;
