-- 0207_fraud_guard_core.selftest.sql
-- Self-rolling-back check of migration 0207. For a prod dry run, concatenate it after the migration with BEGIN;/COMMIT;
-- removed. Always ends by raising SELFTEST_OK 0207 (or a FAIL message), so nothing it does is kept.
-- No nested BEGIN ... END blocks: the dry-run builder rejects any END; inside the self-test.
DO $selftest$
DECLARE
  v_t text;
  v_n int;
  v_sig int;
  v_colour text;
BEGIN
  FOREACH v_t IN ARRAY ARRAY['fraud_guard_settings','fraud_guard_events','fraud_guard_runs','fraud_cases','fraud_guard_role_changes','payment_disputes','fraud_guard_cursors'] LOOP
    IF to_regclass('public.' || v_t) IS NULL THEN RAISE EXCEPTION 'FAIL table missing %', v_t; END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || v_t)::regclass) THEN RAISE EXCEPTION 'FAIL rls %', v_t; END IF;
    IF has_table_privilege('anon', 'public.' || v_t, 'SELECT') OR has_table_privilege('authenticated', 'public.' || v_t, 'SELECT') THEN
      RAISE EXCEPTION 'FAIL privileges %', v_t;
    END IF;
    IF NOT has_table_privilege('service_role', 'public.' || v_t, 'SELECT') THEN RAISE EXCEPTION 'FAIL service_role %', v_t; END IF;
  END LOOP;

  SELECT count(*) INTO v_n FROM public.fraud_guard_settings;
  IF v_n <> 1 THEN RAISE EXCEPTION 'FAIL settings row count %', v_n; END IF;
  IF (SELECT scan_enabled FROM public.fraud_guard_settings WHERE id) IS DISTINCT FROM false THEN RAISE EXCEPTION 'FAIL scan_enabled must seed false'; END IF;

  FOREACH v_t IN ARRAY ARRAY['fraud_guard_events_subject_fail_idx','fraud_guard_events_last_seen_idx'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'fraud_guard_events' AND indexname = v_t) THEN
      RAISE EXCEPTION 'FAIL index missing %', v_t;
    END IF;
  END LOOP;

  SELECT count(*) INTO v_n FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'wallet_payments'
      AND column_name IN ('pay_channel','card_type','card_bin','card_country','card_bank','card_signature');
  IF v_n <> 6 THEN RAISE EXCEPTION 'FAIL wallet_payments columns %', v_n; END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='orders' AND column_name='batch_reference') THEN
    RAISE EXCEPTION 'FAIL orders.batch_reference';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'fraud_guard_role_log_trg' AND tgrelid = 'public.users'::regclass AND NOT tgisinternal) THEN
    RAISE EXCEPTION 'FAIL role trigger';
  END IF;

  PERFORM public.fraud_guard_record('H1', 'orders', 'selftest0207', NULL, 'fail', 'selftest reason', '{}'::jsonb);
  PERFORM public.fraud_guard_record('H1', 'orders', 'selftest0207', NULL, 'fail', 'selftest reason', '{}'::jsonb);
  SELECT count(*) INTO v_n FROM public.fraud_guard_events WHERE subject_id = 'selftest0207';
  IF v_n <> 1 THEN RAISE EXCEPTION 'FAIL event upsert %', v_n; END IF;
  SELECT jsonb_array_length(signals), colour INTO v_sig, v_colour FROM public.fraud_cases WHERE subject_id = 'selftest0207';
  IF v_sig IS DISTINCT FROM 1 OR v_colour IS DISTINCT FROM 'red' THEN RAISE EXCEPTION 'FAIL case upsert % %', v_sig, v_colour; END IF;

  RAISE EXCEPTION 'SELFTEST_OK 0207';
END
$selftest$;
