-- 0208_fraud_guard_rules_data.sql
-- Fraud Guard R1 (watch-only), Task 2: value-out rule evaluators for the data-bundle order tables.
-- Each fraud_guard_eval_<source>(p_after_ts, p_after_id, p_limit) looks at recent rows, records what WOULD be held through
-- fraud_guard_record (0207), clears verdicts that no longer hold (fraud_guard_clear), and returns
-- {"evaluated","fails","exempt","next_ts","next_id","done"}. Nothing blocks anyone.
-- Rules: H1 no payment evidence, H2 paid below the admin floor, H4 suspended buyer, H5 zero/NULL price (H3 is Task 4).
-- Row window: lb_ts(created_at) between now() - 26 hours and now() - 10 minutes, keyset on (lb_ts(created_at), id::text).
-- Every row in the window is read; rows no longer in a value-out status (refunded, failed, reversed ...) get their rules cleared.
-- p_limit is clamped to 1..1000.
-- Functions only: no tables, no column changes. Service role only (EXECUTE revoked from PUBLIC/anon/authenticated).
-- Query shape is meant for the Task 13 indexes: keyset on (lb_ts(created_at), id::text), native-typed id compares, one probe per EXISTS,
-- transactions probes scoped by user_id first (unique (user_id, reference_id, type)).
--
-- PRE-CHECK:  select to_regprocedure('public.fraud_guard_record(text,text,text,uuid,text,text,jsonb)');  -- NOT NULL (0207 applied)
--             select to_regprocedure('public.role_price_for(text,uuid)');                                  -- NOT NULL (0185 applied)
-- VERIFY:     select proname from pg_proc where proname like 'fraud_guard_eval_%' order by 1;              -- 6 rows

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ============ pricing helpers ============

-- Lowest admin-set price tier of a package: min of packages.price, packages.dealer_price and every role_package_prices.price. NULL = no tier known.
CREATE OR REPLACE FUNCTION public.fraud_guard_min_tier(p_package uuid) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $fn$
  SELECT min(t.price) FROM (
    SELECT p.price AS price FROM public.packages p WHERE p.id = p_package AND p.price IS NOT NULL
    UNION ALL
    SELECT p.dealer_price FROM public.packages p WHERE p.id = p_package AND p.dealer_price IS NOT NULL
    UNION ALL
    SELECT rpp.price FROM public.role_package_prices rpp WHERE rpp.package_id = p_package AND rpp.price IS NOT NULL
  ) t
$fn$;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_min_tier(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_min_tier(uuid) TO service_role;

-- What this buyer should pay for a package: their custom price when pricing_mode = 'custom' and a row exists, else the role-ladder price
-- (admin is priced as a user, like pricingSlug in lib/roles/pricing.ts). NULL when nothing is known (then H2 is skipped).
-- This is the CURRENT basis: a role or price change after the order is not visible here (callers mark such H2 results 'unknown').
CREATE OR REPLACE FUNCTION public.fraud_guard_floor_for(p_user uuid, p_package uuid) RETURNS numeric
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  v_role text;
  v_mode text;
  v_custom numeric;
BEGIN
  IF p_user IS NULL OR p_package IS NULL THEN RETURN NULL; END IF;
  SELECT u.role, u.pricing_mode INTO v_role, v_mode FROM public.users u WHERE u.id = p_user;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_mode = 'custom' THEN
    SELECT upp.price INTO v_custom FROM public.user_package_prices upp WHERE upp.user_id = p_user AND upp.package_id = p_package;
    IF v_custom IS NOT NULL THEN RETURN v_custom; END IF;
  END IF;
  RETURN public.role_price_for(CASE WHEN v_role = 'admin' THEN 'user' ELSE v_role END, p_package);
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_floor_for(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_floor_for(uuid, uuid) TO service_role;

-- ============ verdict bookkeeping ============

-- Closes the shadow case of a subject once no failing event is left on it.
CREATE OR REPLACE FUNCTION public.fraud_guard_close_case(p_table text, p_id text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $fn$
  UPDATE public.fraud_cases c
     SET status = 'cleared', decision = 'auto: no failing rule left', updated_at = now()
   WHERE c.subject_type = p_table AND c.subject_id = p_id AND c.status = 'shadow'
     AND NOT EXISTS (SELECT 1 FROM public.fraud_guard_events e
                      WHERE e.subject_table = p_table AND e.subject_id = p_id AND e.verdict = 'fail')
$fn$;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_close_case(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_close_case(text, text) TO service_role;

-- A rule now passes for this subject: drop its fail/unknown event (an exempt event stays) and close the shadow case if nothing else fails.
-- p_close = false lets a caller (fraud_guard_settle) clear several rules and close the case once, after every record is in.
CREATE OR REPLACE FUNCTION public.fraud_guard_clear(p_rule text, p_table text, p_id text, p_close boolean DEFAULT true) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  v_deleted int;
BEGIN
  DELETE FROM public.fraud_guard_events
   WHERE rule = p_rule AND subject_table = p_table AND subject_id = p_id AND verdict IN ('fail', 'unknown');
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  IF v_deleted > 0 AND p_close THEN
    PERFORM public.fraud_guard_close_case(p_table, p_id);
  END IF;
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_clear(text, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_clear(text, text, text, boolean) TO service_role;

-- Verdict value used by the evaluators: NULL means the rule passes.
CREATE OR REPLACE FUNCTION public.fraud_guard_v(p_verdict text, p_reason text, p_detail jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = public
AS $fn$ SELECT jsonb_build_object('verdict', p_verdict, 'reason', p_reason, 'detail', COALESCE(p_detail, '{}'::jsonb)) $fn$;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_v(text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_v(text, text, jsonb) TO service_role;

-- Applies the four rule outcomes of one row: NULL clears, otherwise records. Returns {"fails": n, "exempt": n}.
CREATE OR REPLACE FUNCTION public.fraud_guard_settle(
  p_table text, p_id text, p_user uuid, p_h1 jsonb, p_h2 jsonb, p_h4 jsonb, p_h5 jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  v_rules text[] := ARRAY['H1', 'H2', 'H4', 'H5'];
  v_vals jsonb[] := ARRAY[p_h1, p_h2, p_h4, p_h5];
  v_v jsonb;
  v_fails int := 0;
  v_exempt int := 0;
BEGIN
  -- every record first, then every clear, then one close: a clear can never close a case a later record would have kept open
  FOR i IN 1 .. 4 LOOP
    v_v := v_vals[i];
    IF v_v IS NOT NULL THEN
      PERFORM public.fraud_guard_record(v_rules[i], p_table, p_id, p_user, v_v ->> 'verdict', v_v ->> 'reason', v_v -> 'detail');
      IF v_v ->> 'verdict' = 'fail' THEN
        v_fails := v_fails + 1;
      ELSIF v_v ->> 'verdict' = 'exempt' THEN
        v_exempt := v_exempt + 1;
      END IF;
    END IF;
  END LOOP;
  FOR i IN 1 .. 4 LOOP
    IF v_vals[i] IS NULL THEN
      PERFORM public.fraud_guard_clear(v_rules[i], p_table, p_id, false);
    END IF;
  END LOOP;
  PERFORM public.fraud_guard_close_case(p_table, p_id);
  RETURN jsonb_build_object('fails', v_fails, 'exempt', v_exempt);
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_settle(text, text, uuid, jsonb, jsonb, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_settle(text, text, uuid, jsonb, jsonb, jsonb, jsonb) TO service_role;

-- ============ orders (web, bulk, prize) ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_floor numeric; v_sum numeric; v_res jsonb;
  v_h1 jsonb; v_h2 jsonb; v_h4 jsonb; v_h5 jsonb;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT o.id, o.user_id, o.price, o.package_id, o.batch_reference, o.status, o.created_at, public.lb_ts(o.created_at) AS ts
      FROM public.orders o
     WHERE public.lb_ts(o.created_at) >= v_from_ts
       AND public.lb_ts(o.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(o.created_at), o.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(o.created_at), o.id::text
     LIMIT v_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;
    v_h1 := NULL; v_h2 := NULL; v_h4 := NULL; v_h5 := NULL;

    IF r.status NOT IN ('processing', 'completed') THEN
      NULL; -- left the value-out set: every rule passes, stale verdicts are cleared
    ELSIF EXISTS (SELECT 1 FROM public.leaderboard_deliveries d WHERE d.order_table = 'orders' AND d.order_id = r.id::text) THEN
      v_h1 := public.fraud_guard_v('exempt', 'prize');
    ELSE
      IF r.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = r.user_id AND u.is_suspended IS TRUE) THEN
        v_h4 := public.fraud_guard_v('fail', 'suspended buyer');
      END IF;

      IF coalesce(r.price, 0) <= 0 THEN
        v_h5 := public.fraud_guard_v('fail', 'zero price', jsonb_build_object('price', r.price));
      ELSE
        -- H1: web debit, or a bulk batch debit (batch_reference, else the legacy sibling-sum proof)
        v_paid := EXISTS (SELECT 1 FROM public.transactions t
                           WHERE t.user_id = r.user_id AND t.type = 'debit' AND t.source = 'data_purchase' AND t.reference_id = r.id::text);
        IF NOT v_paid AND r.batch_reference IS NOT NULL THEN
          v_paid := EXISTS (SELECT 1 FROM public.transactions t
                             WHERE t.user_id = r.user_id AND t.type = 'debit' AND t.source = 'bulk_order' AND t.reference_id = r.batch_reference);
        END IF;
        IF NOT v_paid AND r.batch_reference IS NULL AND r.user_id IS NOT NULL THEN
          SELECT sum(s.price) INTO v_sum FROM public.orders s WHERE s.user_id = r.user_id AND s.created_at = r.created_at;
          v_paid := (SELECT count(*) FROM public.transactions t
                      WHERE t.user_id = r.user_id AND t.type = 'debit' AND t.source = 'bulk_order'
                        AND public.lb_ts(t.created_at) BETWEEN r.ts - interval '2 minutes' AND r.ts + interval '2 minutes'
                        AND round(t.amount, 2) = round(v_sum, 2)) = 1;
        END IF;
        IF NOT v_paid THEN
          v_h1 := public.fraud_guard_v('fail', 'no payment found', jsonb_build_object('price', r.price));
        END IF;

        -- H2: only where the row names a package (bulk rows store none, so they are skipped)
        IF r.package_id IS NOT NULL THEN
          v_floor := public.fraud_guard_floor_for(r.user_id, r.package_id);
          IF v_floor IS NOT NULL AND r.price < v_floor - 0.01 THEN
            IF EXISTS (SELECT 1 FROM public.fraud_guard_role_changes c WHERE c.user_id = r.user_id AND c.op = 'update' AND c.changed_at > r.ts) THEN
              v_h2 := public.fraud_guard_v('unknown', 'role changed after order',
                        jsonb_build_object('paid', r.price, 'floor', v_floor, 'floor_basis', 'current'));
            ELSE
              v_h2 := public.fraud_guard_v('fail', 'below admin price',
                        jsonb_build_object('paid', r.price, 'floor', v_floor, 'floor_basis', 'current'));
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;

    v_res := public.fraud_guard_settle('orders', v_id, r.user_id, v_h1, v_h2, v_h4, v_h5);
    v_f := v_f + (v_res ->> 'fails')::int; v_e := v_e + (v_res ->> 'exempt')::int;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

-- ============ shop_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_shop_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_floor numeric; v_owner uuid; v_res jsonb;
  v_h1 jsonb; v_h2 jsonb; v_h5 jsonb;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT o.id, o.shop_id, o.total_price, o.package_id, o.order_status, o.payment_status, public.lb_ts(o.created_at) AS ts
      FROM public.shop_orders o
     WHERE public.lb_ts(o.created_at) >= v_from_ts
       AND public.lb_ts(o.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(o.created_at), o.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(o.created_at), o.id::text
     LIMIT v_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;
    v_h1 := NULL; v_h2 := NULL; v_h5 := NULL;

    IF NOT (r.order_status IN ('processing', 'completed') AND r.payment_status = 'completed') THEN
      NULL;
    ELSIF coalesce(r.total_price, 0) <= 0 THEN
      v_h5 := public.fraud_guard_v('fail', 'zero price', jsonb_build_object('price', r.total_price));
    ELSE
      -- H1: wallet debit by the shop owner (reference is the order id; any payer as a fallback), or a completed gateway payment
      SELECT us.user_id INTO v_owner FROM public.user_shops us WHERE us.id = r.shop_id;
      v_paid := false;
      IF v_owner IS NOT NULL THEN
        v_paid := EXISTS (SELECT 1 FROM public.transactions t
                           WHERE t.user_id = v_owner AND t.type = 'debit' AND t.source = 'wallet_debit' AND t.reference_id = r.id::text);
      END IF;
      IF NOT v_paid THEN
        v_paid := EXISTS (SELECT 1 FROM public.transactions t
                           WHERE t.type = 'debit' AND t.source = 'wallet_debit' AND t.reference_id = r.id::text);
      END IF;
      IF NOT v_paid THEN
        v_paid := EXISTS (SELECT 1 FROM public.wallet_payments w
                           WHERE w.order_id = r.id AND w.status = 'completed' AND w.amount >= r.total_price - 0.01);
      END IF;
      IF NOT v_paid THEN
        v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a WHERE a.order_id = r.id AND a.status = 'completed');
      END IF;
      IF NOT v_paid THEN
        v_h1 := public.fraud_guard_v('fail', 'no payment found', jsonb_build_object('price', r.total_price));
      END IF;

      -- H2: the lowest admin-set tier for the package (ruling R1-4)
      IF r.package_id IS NOT NULL THEN
        v_floor := public.fraud_guard_min_tier(r.package_id);
        IF v_floor IS NOT NULL AND r.total_price < v_floor - 0.01 THEN
          v_h2 := public.fraud_guard_v('fail', 'below admin price',
                    jsonb_build_object('paid', r.total_price, 'floor', v_floor, 'floor_basis', 'current'));
        END IF;
      END IF;
    END IF;

    v_res := public.fraud_guard_settle('shop_orders', v_id, NULL, v_h1, v_h2, NULL, v_h5);
    v_f := v_f + (v_res ->> 'fails')::int; v_e := v_e + (v_res ->> 'exempt')::int;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

-- ============ api_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_api_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_floor numeric; v_res jsonb;
  v_h1 jsonb; v_h2 jsonb; v_h4 jsonb; v_h5 jsonb;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT o.id, o.user_id, o.price, o.package_id, o.status, public.lb_ts(o.created_at) AS ts
      FROM public.api_orders o
     WHERE public.lb_ts(o.created_at) >= v_from_ts
       AND public.lb_ts(o.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(o.created_at), o.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(o.created_at), o.id::text
     LIMIT v_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;
    v_h1 := NULL; v_h2 := NULL; v_h4 := NULL; v_h5 := NULL;

    IF r.status NOT IN ('processing', 'completed') THEN
      NULL;
    ELSE
      IF r.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = r.user_id AND u.is_suspended IS TRUE) THEN
        v_h4 := public.fraud_guard_v('fail', 'suspended buyer');
      END IF;

      IF coalesce(r.price, 0) <= 0 THEN
        v_h5 := public.fraud_guard_v('fail', 'zero price', jsonb_build_object('price', r.price));
      ELSE
        IF NOT EXISTS (SELECT 1 FROM public.transactions t
                        WHERE t.user_id = r.user_id AND t.type = 'debit' AND t.source = 'api_order' AND t.reference_id = r.id::text) THEN
          v_h1 := public.fraud_guard_v('fail', 'no payment found', jsonb_build_object('price', r.price));
        END IF;

        IF r.package_id IS NOT NULL THEN
          v_floor := public.fraud_guard_floor_for(r.user_id, r.package_id);
          IF v_floor IS NOT NULL AND r.price < v_floor - 0.01 THEN
            IF EXISTS (SELECT 1 FROM public.fraud_guard_role_changes c WHERE c.user_id = r.user_id AND c.op = 'update' AND c.changed_at > r.ts) THEN
              v_h2 := public.fraud_guard_v('unknown', 'role changed after order',
                        jsonb_build_object('paid', r.price, 'floor', v_floor, 'floor_basis', 'current'));
            ELSE
              v_h2 := public.fraud_guard_v('fail', 'below admin price',
                        jsonb_build_object('paid', r.price, 'floor', v_floor, 'floor_basis', 'current'));
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;

    v_res := public.fraud_guard_settle('api_orders', v_id, r.user_id, v_h1, v_h2, v_h4, v_h5);
    v_f := v_f + (v_res ->> 'fails')::int; v_e := v_e + (v_res ->> 'exempt')::int;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

-- ============ ussd_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_ussd_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_floor numeric; v_res jsonb;
  v_h1 jsonb; v_h2 jsonb; v_h5 jsonb;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT o.id, o.amount, o.package_id, o.paystack_reference, o.shop_owner_id, o.order_status, o.payment_status, public.lb_ts(o.created_at) AS ts
      FROM public.ussd_orders o
     WHERE public.lb_ts(o.created_at) >= v_from_ts
       AND public.lb_ts(o.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(o.created_at), o.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(o.created_at), o.id::text
     LIMIT v_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;
    v_h1 := NULL; v_h2 := NULL; v_h5 := NULL;

    IF NOT (r.payment_status = 'completed' AND r.order_status IN ('processing', 'completed')) THEN
      NULL;
    ELSIF coalesce(r.amount, 0) <= 0 THEN
      v_h5 := public.fraud_guard_v('fail', 'zero price', jsonb_build_object('price', r.amount));
    ELSE
      -- H1: Hubtel wallet debit (debited/fulfilled), wallet debit, Paystack attempt, or Hubtel payment (one probe each)
      v_paid := EXISTS (SELECT 1 FROM public.hubtel_wallet_payments w
                         WHERE w.order_table = 'ussd_orders' AND w.order_id = r.id AND w.state IN ('debited', 'fulfilled'));
      IF NOT v_paid AND r.shop_owner_id IS NOT NULL THEN
        v_paid := EXISTS (SELECT 1 FROM public.transactions t
                           WHERE t.user_id = r.shop_owner_id AND t.type = 'debit' AND t.source = 'ussd_data_purchase' AND t.reference_id = r.id::text);
      END IF;
      IF NOT v_paid THEN
        v_paid := EXISTS (SELECT 1 FROM public.transactions t
                           WHERE t.type = 'debit' AND t.source = 'ussd_data_purchase' AND t.reference_id = r.id::text);
      END IF;
      IF NOT v_paid THEN
        v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a WHERE a.reference = r.id::text AND a.status = 'completed');
      END IF;
      IF NOT v_paid AND r.paystack_reference IS NOT NULL THEN
        v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a WHERE a.reference = r.paystack_reference AND a.status = 'completed');
      END IF;
      IF NOT v_paid THEN
        v_paid := EXISTS (SELECT 1 FROM public.hubtel_transactions h
                           WHERE h.order_table = 'ussd_orders' AND h.order_id = r.id AND (h.paid_at IS NOT NULL OR coalesce(h.amount_paid, 0) > 0));
      END IF;
      IF NOT v_paid THEN
        v_h1 := public.fraud_guard_v('fail', 'no payment found', jsonb_build_object('price', r.amount));
      END IF;

      IF r.package_id IS NOT NULL THEN
        v_floor := public.fraud_guard_min_tier(r.package_id);
        IF v_floor IS NOT NULL AND r.amount < v_floor - 0.01 THEN
          v_h2 := public.fraud_guard_v('fail', 'below admin price',
                    jsonb_build_object('paid', r.amount, 'floor', v_floor, 'floor_basis', 'current'));
        END IF;
      END IF;
    END IF;

    v_res := public.fraud_guard_settle('ussd_orders', v_id, NULL, v_h1, v_h2, NULL, v_h5);
    v_f := v_f + (v_res ->> 'fails')::int; v_e := v_e + (v_res ->> 'exempt')::int;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

-- ============ ussd_shop_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_ussd_shop_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_floor numeric; v_res jsonb;
  v_h1 jsonb; v_h2 jsonb; v_h5 jsonb;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT o.id, o.amount, o.package_id, o.paystack_reference, o.order_status, o.payment_status, public.lb_ts(o.created_at) AS ts
      FROM public.ussd_shop_orders o
     WHERE public.lb_ts(o.created_at) >= v_from_ts
       AND public.lb_ts(o.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(o.created_at), o.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(o.created_at), o.id::text
     LIMIT v_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;
    v_h1 := NULL; v_h2 := NULL; v_h5 := NULL;

    IF NOT (r.payment_status = 'completed' AND r.order_status IN ('processing', 'completed')) THEN
      NULL;
    ELSIF coalesce(r.amount, 0) <= 0 THEN
      v_h5 := public.fraud_guard_v('fail', 'zero price', jsonb_build_object('price', r.amount));
    ELSE
      -- H1: gateway only (Paystack attempt or Hubtel payment), one probe each
      v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a WHERE a.reference = r.id::text AND a.status = 'completed');
      IF NOT v_paid AND r.paystack_reference IS NOT NULL THEN
        v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a WHERE a.reference = r.paystack_reference AND a.status = 'completed');
      END IF;
      IF NOT v_paid THEN
        v_paid := EXISTS (SELECT 1 FROM public.hubtel_transactions h
                           WHERE h.order_table = 'ussd_shop_orders' AND h.order_id = r.id AND (h.paid_at IS NOT NULL OR coalesce(h.amount_paid, 0) > 0));
      END IF;
      IF NOT v_paid THEN
        v_h1 := public.fraud_guard_v('fail', 'no payment found', jsonb_build_object('price', r.amount));
      END IF;

      IF r.package_id IS NOT NULL THEN
        v_floor := public.fraud_guard_min_tier(r.package_id);
        IF v_floor IS NOT NULL AND r.amount < v_floor - 0.01 THEN
          v_h2 := public.fraud_guard_v('fail', 'below admin price',
                    jsonb_build_object('paid', r.amount, 'floor', v_floor, 'floor_basis', 'current'));
        END IF;
      END IF;
    END IF;

    v_res := public.fraud_guard_settle('ussd_shop_orders', v_id, NULL, v_h1, v_h2, NULL, v_h5);
    v_f := v_f + (v_res ->> 'fails')::int; v_e := v_e + (v_res ->> 'exempt')::int;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

-- ============ hubtel_data_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_hubtel_data_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_paid_amt numeric; v_floor numeric; v_hex text; v_orig uuid; v_res jsonb;
  v_h1 jsonb; v_h2 jsonb; v_h4 jsonb; v_h5 jsonb;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT o.id, o.user_id, o.reference_code, o.special_group_id, o.payment_reference, o.amount, o.paid_amount, o.cashback_amount,
           o.status, o.payment_status, public.lb_ts(o.created_at) AS ts
      FROM public.hubtel_data_orders o
     WHERE public.lb_ts(o.created_at) >= v_from_ts
       AND public.lb_ts(o.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(o.created_at), o.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(o.created_at), o.id::text
     LIMIT v_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;
    v_h1 := NULL; v_h2 := NULL; v_h4 := NULL; v_h5 := NULL;

    IF NOT (r.status IN ('processing', 'completed') AND r.payment_status = 'paid') THEN
      NULL;
    ELSIF r.reference_code LIKE 'SBR-%' THEN
      -- Admin resend of a Special unit: SBR-<original id hex>, free by design when the original was paid. Only the exact shape is trusted.
      v_orig := NULL;
      IF r.reference_code ~ '^SBR-[0-9A-F]{32}$' THEN
        v_hex := lower(substr(r.reference_code, 5));
        v_orig := (substr(v_hex, 1, 8) || '-' || substr(v_hex, 9, 4) || '-' || substr(v_hex, 13, 4) || '-' ||
                   substr(v_hex, 17, 4) || '-' || substr(v_hex, 21, 12))::uuid;
      END IF;
      IF v_orig IS NOT NULL AND EXISTS (SELECT 1 FROM public.hubtel_data_orders x WHERE x.id = v_orig AND x.payment_status = 'paid') THEN
        v_h1 := public.fraud_guard_v('exempt', 'admin resend');
      ELSE
        v_h1 := public.fraud_guard_v('fail', 'no payment found', jsonb_build_object('price', r.amount));
      END IF;
    ELSE
      IF r.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = r.user_id AND u.is_suspended IS TRUE) THEN
        v_h4 := public.fraud_guard_v('fail', 'suspended buyer');
      END IF;

      v_paid_amt := coalesce(r.paid_amount, r.amount);
      IF coalesce(v_paid_amt, 0) <= 0 THEN
        v_h5 := public.fraud_guard_v('fail', 'zero price', jsonb_build_object('price', v_paid_amt));
      ELSE
        -- H1: wallet debit (single, or one SPECIAL- debit for the whole group; scoped to the buyer when known) or a completed gateway payment
        IF r.user_id IS NOT NULL THEN
          v_paid := EXISTS (SELECT 1 FROM public.transactions t
                             WHERE t.user_id = r.user_id AND t.type = 'debit' AND t.source = 'standard_bundle' AND t.reference_id = r.reference_code);
          IF NOT v_paid AND r.special_group_id IS NOT NULL THEN
            v_paid := EXISTS (SELECT 1 FROM public.transactions t
                               WHERE t.user_id = r.user_id AND t.type = 'debit' AND t.reference_id = 'SPECIAL-' || r.special_group_id::text);
          END IF;
        ELSE
          v_paid := EXISTS (SELECT 1 FROM public.transactions t
                             WHERE t.type = 'debit' AND t.source = 'standard_bundle' AND t.reference_id = r.reference_code);
          IF NOT v_paid AND r.special_group_id IS NOT NULL THEN
            v_paid := EXISTS (SELECT 1 FROM public.transactions t
                               WHERE t.type = 'debit' AND t.reference_id = 'SPECIAL-' || r.special_group_id::text);
          END IF;
        END IF;
        IF NOT v_paid AND r.payment_reference IS NOT NULL THEN
          v_paid := EXISTS (SELECT 1 FROM public.wallet_payments w WHERE w.reference = r.payment_reference AND w.status = 'completed');
        END IF;
        IF NOT v_paid THEN
          v_h1 := public.fraud_guard_v('fail', 'no payment found', jsonb_build_object('price', v_paid_amt));
        END IF;

        -- H2: paid must be at least the face amount less any cashback (the floor comes from the row itself)
        v_floor := r.amount - coalesce(r.cashback_amount, 0);
        IF v_paid_amt < v_floor - 0.01 THEN
          v_h2 := public.fraud_guard_v('fail', 'below admin price',
                    jsonb_build_object('paid', v_paid_amt, 'floor', v_floor, 'floor_basis', 'row'));
        END IF;
      END IF;
    END IF;

    v_res := public.fraud_guard_settle('hubtel_data_orders', v_id, r.user_id, v_h1, v_h2, v_h4, v_h5);
    v_f := v_f + (v_res ->> 'fails')::int; v_e := v_e + (v_res ->> 'exempt')::int;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_orders(timestamptz, text, int) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_shop_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_shop_orders(timestamptz, text, int) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_api_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_api_orders(timestamptz, text, int) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_ussd_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_ussd_orders(timestamptz, text, int) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_ussd_shop_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_ussd_shop_orders(timestamptz, text, int) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_hubtel_data_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_hubtel_data_orders(timestamptz, text, int) TO service_role;

COMMIT;
