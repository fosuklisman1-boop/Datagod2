-- 0208_fraud_guard_rules_data.sql
-- Fraud Guard R1 (watch-only), Task 2: value-out rule evaluators for the data-bundle order tables.
-- Each fraud_guard_eval_<source>(p_after_ts, p_after_id, p_limit) looks at recent value-out rows, records what WOULD be held through
-- fraud_guard_record (0207), and returns {"evaluated","fails","exempt","next_ts","next_id","done"}. Nothing blocks anyone.
-- Rules: H1 no payment evidence, H2 paid below the admin floor, H4 suspended buyer, H5 zero/NULL price (H3 is Task 4).
-- Row window: lb_ts(created_at) between now() - 26 hours and now() - 10 minutes, keyset on (lb_ts(created_at), id::text).
-- Functions only: no tables, no column changes. Service role only (EXECUTE revoked from PUBLIC/anon/authenticated).
--
-- PRE-CHECK:  select to_regprocedure('public.fraud_guard_record(text,text,text,uuid,text,text,jsonb)');  -- NOT NULL (0207 applied)
--             select to_regprocedure('public.role_price_for(text,uuid)');                                  -- NOT NULL (0185 applied)
-- VERIFY:     select proname from pg_proc where proname like 'fraud_guard_eval_%' order by 1;              -- 6 rows

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ============ helpers ============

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

-- ============ orders (web, bulk, prize) ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_floor numeric; v_sum numeric;
BEGIN
  FOR r IN
    SELECT o.id, o.user_id, o.price, o.package_id, o.batch_reference, o.created_at, public.lb_ts(o.created_at) AS ts
      FROM public.orders o
     WHERE o.status IN ('processing', 'completed')
       AND public.lb_ts(o.created_at) >= now() - interval '26 hours'
       AND public.lb_ts(o.created_at) <  now() - interval '10 minutes'
       AND (p_after_ts IS NULL OR (public.lb_ts(o.created_at), o.id::text) > (p_after_ts, coalesce(p_after_id, '')))
     ORDER BY public.lb_ts(o.created_at), o.id::text
     LIMIT p_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;

    IF EXISTS (SELECT 1 FROM public.leaderboard_deliveries d WHERE d.order_table = 'orders' AND d.order_id = r.id::text) THEN
      PERFORM public.fraud_guard_record('H1', 'orders', v_id, r.user_id, 'exempt', 'prize', '{}'::jsonb);
      v_e := v_e + 1;
      CONTINUE;
    END IF;

    IF r.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = r.user_id AND u.is_suspended IS TRUE) THEN
      PERFORM public.fraud_guard_record('H4', 'orders', v_id, r.user_id, 'fail', 'suspended buyer', '{}'::jsonb);
      v_f := v_f + 1;
    END IF;

    IF coalesce(r.price, 0) <= 0 THEN
      PERFORM public.fraud_guard_record('H5', 'orders', v_id, r.user_id, 'fail', 'zero price', jsonb_build_object('price', r.price));
      v_f := v_f + 1;
      CONTINUE;
    END IF;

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
      PERFORM public.fraud_guard_record('H1', 'orders', v_id, r.user_id, 'fail', 'no payment found', jsonb_build_object('price', r.price));
      v_f := v_f + 1;
    END IF;

    -- H2: only where the row names a package (bulk rows store none, so they are skipped)
    IF r.package_id IS NOT NULL THEN
      v_floor := public.fraud_guard_floor_for(r.user_id, r.package_id);
      IF v_floor IS NOT NULL AND r.price < v_floor - 0.01 THEN
        PERFORM public.fraud_guard_record('H2', 'orders', v_id, r.user_id, 'fail', 'below admin price',
                                          jsonb_build_object('paid', r.price, 'floor', v_floor));
        v_f := v_f + 1;
      END IF;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < p_limit);
END
$fn$;

-- ============ shop_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_shop_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_floor numeric;
BEGIN
  FOR r IN
    SELECT o.id, o.shop_id, o.total_price, o.package_id, public.lb_ts(o.created_at) AS ts
      FROM public.shop_orders o
     WHERE o.order_status IN ('processing', 'completed') AND o.payment_status = 'completed'
       AND public.lb_ts(o.created_at) >= now() - interval '26 hours'
       AND public.lb_ts(o.created_at) <  now() - interval '10 minutes'
       AND (p_after_ts IS NULL OR (public.lb_ts(o.created_at), o.id::text) > (p_after_ts, coalesce(p_after_id, '')))
     ORDER BY public.lb_ts(o.created_at), o.id::text
     LIMIT p_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;

    IF coalesce(r.total_price, 0) <= 0 THEN
      PERFORM public.fraud_guard_record('H5', 'shop_orders', v_id, NULL, 'fail', 'zero price', jsonb_build_object('price', r.total_price));
      v_f := v_f + 1;
      CONTINUE;
    END IF;

    -- H1: wallet debit (reference is the order id), or a completed gateway payment that covers the price
    v_paid := EXISTS (SELECT 1 FROM public.transactions t
                       WHERE t.type = 'debit' AND t.source = 'wallet_debit' AND t.reference_id = r.id::text);
    IF NOT v_paid THEN
      v_paid := EXISTS (SELECT 1 FROM public.wallet_payments w
                         WHERE w.order_id::text = r.id::text AND w.status = 'completed' AND w.amount >= r.total_price - 0.01);
    END IF;
    IF NOT v_paid THEN
      v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a
                         WHERE a.order_id::text = r.id::text AND a.status = 'completed');
    END IF;
    IF NOT v_paid THEN
      PERFORM public.fraud_guard_record('H1', 'shop_orders', v_id, NULL, 'fail', 'no payment found', jsonb_build_object('price', r.total_price));
      v_f := v_f + 1;
    END IF;

    -- H2: the lowest admin-set tier for the package (ruling R1-4)
    IF r.package_id IS NOT NULL THEN
      v_floor := public.fraud_guard_min_tier(r.package_id);
      IF v_floor IS NOT NULL AND r.total_price < v_floor - 0.01 THEN
        PERFORM public.fraud_guard_record('H2', 'shop_orders', v_id, NULL, 'fail', 'below admin price',
                                          jsonb_build_object('paid', r.total_price, 'floor', v_floor));
        v_f := v_f + 1;
      END IF;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < p_limit);
END
$fn$;

-- ============ api_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_api_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_floor numeric;
BEGIN
  FOR r IN
    SELECT o.id, o.user_id, o.price, o.package_id, public.lb_ts(o.created_at) AS ts
      FROM public.api_orders o
     WHERE o.status IN ('processing', 'completed')
       AND public.lb_ts(o.created_at) >= now() - interval '26 hours'
       AND public.lb_ts(o.created_at) <  now() - interval '10 minutes'
       AND (p_after_ts IS NULL OR (public.lb_ts(o.created_at), o.id::text) > (p_after_ts, coalesce(p_after_id, '')))
     ORDER BY public.lb_ts(o.created_at), o.id::text
     LIMIT p_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;

    IF r.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = r.user_id AND u.is_suspended IS TRUE) THEN
      PERFORM public.fraud_guard_record('H4', 'api_orders', v_id, r.user_id, 'fail', 'suspended buyer', '{}'::jsonb);
      v_f := v_f + 1;
    END IF;

    IF coalesce(r.price, 0) <= 0 THEN
      PERFORM public.fraud_guard_record('H5', 'api_orders', v_id, r.user_id, 'fail', 'zero price', jsonb_build_object('price', r.price));
      v_f := v_f + 1;
      CONTINUE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM public.transactions t
                    WHERE t.user_id = r.user_id AND t.type = 'debit' AND t.source = 'api_order' AND t.reference_id = r.id::text) THEN
      PERFORM public.fraud_guard_record('H1', 'api_orders', v_id, r.user_id, 'fail', 'no payment found', jsonb_build_object('price', r.price));
      v_f := v_f + 1;
    END IF;

    IF r.package_id IS NOT NULL THEN
      v_floor := public.fraud_guard_floor_for(r.user_id, r.package_id);
      IF v_floor IS NOT NULL AND r.price < v_floor - 0.01 THEN
        PERFORM public.fraud_guard_record('H2', 'api_orders', v_id, r.user_id, 'fail', 'below admin price',
                                          jsonb_build_object('paid', r.price, 'floor', v_floor));
        v_f := v_f + 1;
      END IF;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < p_limit);
END
$fn$;

-- ============ ussd_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_ussd_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_floor numeric;
BEGIN
  FOR r IN
    SELECT o.id, o.amount, o.package_id, o.paystack_reference, public.lb_ts(o.created_at) AS ts
      FROM public.ussd_orders o
     WHERE o.payment_status = 'completed' AND o.order_status IN ('processing', 'completed')
       AND public.lb_ts(o.created_at) >= now() - interval '26 hours'
       AND public.lb_ts(o.created_at) <  now() - interval '10 minutes'
       AND (p_after_ts IS NULL OR (public.lb_ts(o.created_at), o.id::text) > (p_after_ts, coalesce(p_after_id, '')))
     ORDER BY public.lb_ts(o.created_at), o.id::text
     LIMIT p_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;

    IF coalesce(r.amount, 0) <= 0 THEN
      PERFORM public.fraud_guard_record('H5', 'ussd_orders', v_id, NULL, 'fail', 'zero price', jsonb_build_object('price', r.amount));
      v_f := v_f + 1;
      CONTINUE;
    END IF;

    -- H1: wallet debit, Paystack attempt, Hubtel payment or Hubtel wallet debit
    v_paid := EXISTS (SELECT 1 FROM public.transactions t
                       WHERE t.type = 'debit' AND t.source = 'ussd_data_purchase' AND t.reference_id = r.id::text);
    IF NOT v_paid THEN
      v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a
                         WHERE a.status = 'completed' AND (a.reference = r.id::text OR (r.paystack_reference IS NOT NULL AND a.reference = r.paystack_reference)));
    END IF;
    IF NOT v_paid THEN
      v_paid := EXISTS (SELECT 1 FROM public.hubtel_transactions h
                         WHERE h.order_table = 'ussd_orders' AND h.order_id = r.id AND (h.paid_at IS NOT NULL OR coalesce(h.amount_paid, 0) > 0));
    END IF;
    IF NOT v_paid THEN
      v_paid := EXISTS (SELECT 1 FROM public.hubtel_wallet_payments w WHERE w.order_table = 'ussd_orders' AND w.order_id = r.id);
    END IF;
    IF NOT v_paid THEN
      PERFORM public.fraud_guard_record('H1', 'ussd_orders', v_id, NULL, 'fail', 'no payment found', jsonb_build_object('price', r.amount));
      v_f := v_f + 1;
    END IF;

    IF r.package_id IS NOT NULL THEN
      v_floor := public.fraud_guard_min_tier(r.package_id);
      IF v_floor IS NOT NULL AND r.amount < v_floor - 0.01 THEN
        PERFORM public.fraud_guard_record('H2', 'ussd_orders', v_id, NULL, 'fail', 'below admin price',
                                          jsonb_build_object('paid', r.amount, 'floor', v_floor));
        v_f := v_f + 1;
      END IF;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < p_limit);
END
$fn$;

-- ============ ussd_shop_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_ussd_shop_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_floor numeric;
BEGIN
  FOR r IN
    SELECT o.id, o.amount, o.package_id, o.paystack_reference, public.lb_ts(o.created_at) AS ts
      FROM public.ussd_shop_orders o
     WHERE o.payment_status = 'completed' AND o.order_status IN ('processing', 'completed')
       AND public.lb_ts(o.created_at) >= now() - interval '26 hours'
       AND public.lb_ts(o.created_at) <  now() - interval '10 minutes'
       AND (p_after_ts IS NULL OR (public.lb_ts(o.created_at), o.id::text) > (p_after_ts, coalesce(p_after_id, '')))
     ORDER BY public.lb_ts(o.created_at), o.id::text
     LIMIT p_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;

    IF coalesce(r.amount, 0) <= 0 THEN
      PERFORM public.fraud_guard_record('H5', 'ussd_shop_orders', v_id, NULL, 'fail', 'zero price', jsonb_build_object('price', r.amount));
      v_f := v_f + 1;
      CONTINUE;
    END IF;

    -- H1: gateway only (Paystack attempt or Hubtel payment)
    v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a
                       WHERE a.status = 'completed' AND (a.reference = r.id::text OR (r.paystack_reference IS NOT NULL AND a.reference = r.paystack_reference)));
    IF NOT v_paid THEN
      v_paid := EXISTS (SELECT 1 FROM public.hubtel_transactions h
                         WHERE h.order_table = 'ussd_shop_orders' AND h.order_id = r.id AND (h.paid_at IS NOT NULL OR coalesce(h.amount_paid, 0) > 0));
    END IF;
    IF NOT v_paid THEN
      PERFORM public.fraud_guard_record('H1', 'ussd_shop_orders', v_id, NULL, 'fail', 'no payment found', jsonb_build_object('price', r.amount));
      v_f := v_f + 1;
    END IF;

    IF r.package_id IS NOT NULL THEN
      v_floor := public.fraud_guard_min_tier(r.package_id);
      IF v_floor IS NOT NULL AND r.amount < v_floor - 0.01 THEN
        PERFORM public.fraud_guard_record('H2', 'ussd_shop_orders', v_id, NULL, 'fail', 'below admin price',
                                          jsonb_build_object('paid', r.amount, 'floor', v_floor));
        v_f := v_f + 1;
      END IF;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < p_limit);
END
$fn$;

-- ============ hubtel_data_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_hubtel_data_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_paid_amt numeric; v_floor numeric;
BEGIN
  FOR r IN
    SELECT o.id, o.user_id, o.reference_code, o.special_group_id, o.payment_reference, o.amount, o.paid_amount, o.cashback_amount,
           public.lb_ts(o.created_at) AS ts
      FROM public.hubtel_data_orders o
     WHERE o.status IN ('processing', 'completed') AND o.payment_status = 'paid'
       AND public.lb_ts(o.created_at) >= now() - interval '26 hours'
       AND public.lb_ts(o.created_at) <  now() - interval '10 minutes'
       AND (p_after_ts IS NULL OR (public.lb_ts(o.created_at), o.id::text) > (p_after_ts, coalesce(p_after_id, '')))
     ORDER BY public.lb_ts(o.created_at), o.id::text
     LIMIT p_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;

    -- Admin resend of a Special unit: reference SBR-<original id hex>, free by design when the original was paid
    IF r.reference_code LIKE 'SBR-%' THEN
      IF EXISTS (SELECT 1 FROM public.hubtel_data_orders x
                  WHERE x.payment_status = 'paid' AND 'SBR-' || upper(replace(x.id::text, '-', '')) = r.reference_code) THEN
        PERFORM public.fraud_guard_record('H1', 'hubtel_data_orders', v_id, r.user_id, 'exempt', 'admin resend', '{}'::jsonb);
        v_e := v_e + 1;
      ELSE
        PERFORM public.fraud_guard_record('H1', 'hubtel_data_orders', v_id, r.user_id, 'fail', 'no payment found', jsonb_build_object('price', r.amount));
        v_f := v_f + 1;
      END IF;
      CONTINUE;
    END IF;

    IF r.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = r.user_id AND u.is_suspended IS TRUE) THEN
      PERFORM public.fraud_guard_record('H4', 'hubtel_data_orders', v_id, r.user_id, 'fail', 'suspended buyer', '{}'::jsonb);
      v_f := v_f + 1;
    END IF;

    v_paid_amt := coalesce(r.paid_amount, r.amount);
    IF coalesce(v_paid_amt, 0) <= 0 THEN
      PERFORM public.fraud_guard_record('H5', 'hubtel_data_orders', v_id, r.user_id, 'fail', 'zero price', jsonb_build_object('price', v_paid_amt));
      v_f := v_f + 1;
      CONTINUE;
    END IF;

    -- H1: wallet debit (single, or one SPECIAL- debit for the whole group) or a completed gateway payment
    v_paid := EXISTS (SELECT 1 FROM public.transactions t
                       WHERE t.type = 'debit' AND t.source = 'standard_bundle' AND t.reference_id = r.reference_code);
    IF NOT v_paid AND r.special_group_id IS NOT NULL THEN
      v_paid := EXISTS (SELECT 1 FROM public.transactions t
                         WHERE t.type = 'debit' AND t.reference_id = 'SPECIAL-' || r.special_group_id::text);
    END IF;
    IF NOT v_paid AND r.payment_reference IS NOT NULL THEN
      v_paid := EXISTS (SELECT 1 FROM public.wallet_payments w WHERE w.reference = r.payment_reference AND w.status = 'completed');
    END IF;
    IF NOT v_paid THEN
      PERFORM public.fraud_guard_record('H1', 'hubtel_data_orders', v_id, r.user_id, 'fail', 'no payment found', jsonb_build_object('price', v_paid_amt));
      v_f := v_f + 1;
    END IF;

    -- H2: paid must be at least the face amount less any cashback
    v_floor := r.amount - coalesce(r.cashback_amount, 0);
    IF v_paid_amt < v_floor - 0.01 THEN
      PERFORM public.fraud_guard_record('H2', 'hubtel_data_orders', v_id, r.user_id, 'fail', 'below admin price',
                                        jsonb_build_object('paid', v_paid_amt, 'floor', v_floor));
      v_f := v_f + 1;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < p_limit);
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
