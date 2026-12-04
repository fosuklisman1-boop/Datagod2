-- 0209_fraud_guard_rules_products.sql
-- Fraud Guard R1 (watch-only), Task 3: value-out rule evaluators for the non-bundle products: airtime, utility bills, results checkers,
-- AFA (web + USSD), USSD shop activation/token purchases and dealer subscriptions.
-- Same contract as 0208: fraud_guard_eval_<source>(p_after_ts, p_after_id, p_limit) records what WOULD be held through fraud_guard_record
-- (0207), clears verdicts that no longer hold, and returns {"evaluated","fails","exempt","next_ts","next_id","done"}. Nothing blocks anyone.
-- Rules: H1 no payment evidence, H2 paid below the expected amount (bills and subscriptions only in R1), H4 suspended buyer, H5 zero/NULL price.
-- Row window: lb_ts(created_at) between now() - 26 hours and now() - 10 minutes, keyset on (lb_ts(created_at), id::text).
-- Every row in the window is read; rows no longer in a value-out status get all four rules cleared.
-- Event detail carries numbers and flags only, never a phone, name or email.
-- Reuses the helpers 0207/0208 define (fraud_guard_record, fraud_guard_settle, fraud_guard_clear, fraud_guard_close_case, fraud_guard_v);
-- this migration only adds the seven evaluators. Functions only: no tables, no column changes. Service role only.
-- Query shape is meant for the Task 13 indexes: native uuid compares, one probe per EXISTS, transactions probes scoped by user_id when the
-- payer is known (unique (user_id, reference_id, type)), unscoped only where the payer cannot be known.
--
-- PRE-CHECK:  select to_regprocedure('public.fraud_guard_settle(text,text,uuid,jsonb,jsonb,jsonb,jsonb)');  -- NOT NULL (0208 applied)
-- VERIFY:     select proname from pg_proc where proname like 'fraud_guard_eval_%' order by 1;              -- 13 rows

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ============ airtime_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_airtime_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_res jsonb;
  v_h1 jsonb; v_h2 jsonb; v_h4 jsonb; v_h5 jsonb;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT x.id, x.user_id, x.total_paid, x.status, x.payment_status, x.transaction_id, public.lb_ts(x.created_at) AS ts
      FROM public.airtime_orders x
     WHERE public.lb_ts(x.created_at) >= v_from_ts
       AND public.lb_ts(x.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(x.created_at), x.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(x.created_at), x.id::text
     LIMIT v_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;
    v_h1 := NULL; v_h2 := NULL; v_h4 := NULL; v_h5 := NULL;

    IF r.status NOT IN ('processing', 'completed') THEN
      NULL; -- left the value-out set: every rule passes, stale verdicts are cleared
    ELSIF EXISTS (SELECT 1 FROM public.leaderboard_deliveries d WHERE d.order_table = 'airtime_orders' AND d.order_id = r.id::text) THEN
      v_h1 := public.fraud_guard_v('exempt', 'prize');
    ELSE
      IF r.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = r.user_id AND u.is_suspended IS TRUE) THEN
        v_h4 := public.fraud_guard_v('fail', 'suspended buyer');
      END IF;

      IF coalesce(r.total_paid, 0) <= 0 THEN
        v_h5 := public.fraud_guard_v('fail', 'zero price', jsonb_build_object('price', r.total_paid));
      ELSE
        -- H1: wallet debit (scoped to the buyer when known), Hubtel wallet debit, storefront/Paystack payment, or Hubtel USSD payment
        IF r.user_id IS NOT NULL THEN
          v_paid := EXISTS (SELECT 1 FROM public.transactions t
                             WHERE t.user_id = r.user_id AND t.type = 'debit' AND t.source = 'airtime_purchase' AND t.reference_id = r.id::text);
        ELSE
          v_paid := EXISTS (SELECT 1 FROM public.transactions t
                             WHERE t.type = 'debit' AND t.source = 'airtime_purchase' AND t.reference_id = r.id::text);
        END IF;
        IF NOT v_paid THEN
          v_paid := EXISTS (SELECT 1 FROM public.hubtel_wallet_payments w
                             WHERE w.order_table = 'airtime_orders' AND w.order_id = r.id AND w.state IN ('debited', 'fulfilled'));
        END IF;
        IF NOT v_paid THEN
          v_paid := EXISTS (SELECT 1 FROM public.wallet_payments w WHERE w.order_id = r.id AND w.status = 'completed');
        END IF;
        IF NOT v_paid THEN
          v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a WHERE a.order_id = r.id AND a.status = 'completed');
        END IF;
        IF NOT v_paid THEN
          v_paid := EXISTS (SELECT 1 FROM public.hubtel_transactions h
                             WHERE h.order_table = 'airtime_orders' AND h.order_id = r.id AND (h.paid_at IS NOT NULL OR coalesce(h.amount_paid, 0) > 0));
        END IF;
        -- WhatsApp-shop / hosted Paystack MoMo: charged with reference = order id and no payment_attempts row; markAirtimeOrderPaid
        -- flips payment_status to completed and stamps the gateway transaction id (lib/airtime-service.ts:199-203)
        IF NOT v_paid THEN
          v_paid := r.payment_status = 'completed' AND r.transaction_id IS NOT NULL;
        END IF;
        IF NOT v_paid THEN
          v_h1 := public.fraud_guard_v('fail', 'no payment found', jsonb_build_object('price', r.total_paid));
        END IF;
        -- H2 is not evaluated for airtime in R1
      END IF;
    END IF;

    v_res := public.fraud_guard_settle('airtime_orders', v_id, r.user_id, v_h1, v_h2, v_h4, v_h5);
    v_f := v_f + (v_res ->> 'fails')::int; v_e := v_e + (v_res ->> 'exempt')::int;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

-- ============ hubtel_bill_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_hubtel_bill_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_paid_amt numeric; v_floor numeric; v_res jsonb;
  v_h1 jsonb; v_h2 jsonb; v_h4 jsonb; v_h5 jsonb;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT x.id, x.user_id, x.reference_code, x.payment_reference, x.amount, x.paid_amount, x.cashback_amount,
           x.status, x.payment_status, public.lb_ts(x.created_at) AS ts
      FROM public.hubtel_bill_orders x
     WHERE public.lb_ts(x.created_at) >= v_from_ts
       AND public.lb_ts(x.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(x.created_at), x.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(x.created_at), x.id::text
     LIMIT v_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;
    v_h1 := NULL; v_h2 := NULL; v_h4 := NULL; v_h5 := NULL;

    IF NOT (r.status IN ('processing', 'completed') AND r.payment_status = 'paid') THEN
      NULL;
    ELSE
      IF r.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = r.user_id AND u.is_suspended IS TRUE) THEN
        v_h4 := public.fraud_guard_v('fail', 'suspended buyer');
      END IF;

      v_paid_amt := coalesce(r.paid_amount, r.amount);
      IF coalesce(v_paid_amt, 0) <= 0 THEN
        v_h5 := public.fraud_guard_v('fail', 'zero price', jsonb_build_object('price', v_paid_amt));
      ELSE
        -- H1: wallet debit (reference is the bill's reference_code), or a completed/paid gateway payment on its payment_reference
        IF r.user_id IS NOT NULL THEN
          v_paid := EXISTS (SELECT 1 FROM public.transactions t
                             WHERE t.user_id = r.user_id AND t.type = 'debit' AND t.source = 'utility_bill' AND t.reference_id = r.reference_code);
        ELSE
          v_paid := EXISTS (SELECT 1 FROM public.transactions t
                             WHERE t.type = 'debit' AND t.source = 'utility_bill' AND t.reference_id = r.reference_code);
        END IF;
        IF NOT v_paid AND r.payment_reference IS NOT NULL THEN
          v_paid := EXISTS (SELECT 1 FROM public.wallet_payments w WHERE w.reference = r.payment_reference AND w.status = 'completed');
        END IF;
        IF NOT v_paid AND r.payment_reference IS NOT NULL THEN
          v_paid := EXISTS (SELECT 1 FROM public.hubtel_payments h WHERE h.reference = r.payment_reference AND h.status = 'paid');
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

    v_res := public.fraud_guard_settle('hubtel_bill_orders', v_id, r.user_id, v_h1, v_h2, v_h4, v_h5);
    v_f := v_f + (v_res ->> 'fails')::int; v_e := v_e + (v_res ->> 'exempt')::int;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

-- ============ results_checker_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_results_checker_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_res jsonb;
  v_h1 jsonb; v_h2 jsonb; v_h4 jsonb; v_h5 jsonb;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT x.id, x.user_id, x.total_paid, x.status, x.payment_status, x.channel, public.lb_ts(x.created_at) AS ts
      FROM public.results_checker_orders x
     WHERE public.lb_ts(x.created_at) >= v_from_ts
       AND public.lb_ts(x.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(x.created_at), x.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(x.created_at), x.id::text
     LIMIT v_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;
    v_h1 := NULL; v_h2 := NULL; v_h4 := NULL; v_h5 := NULL;

    IF r.status IS DISTINCT FROM 'completed' THEN
      NULL;
    ELSE
      IF r.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = r.user_id AND u.is_suspended IS TRUE) THEN
        v_h4 := public.fraud_guard_v('fail', 'suspended buyer');
      END IF;

      IF coalesce(r.total_paid, 0) <= 0 THEN
        v_h5 := public.fraud_guard_v('fail', 'zero price', jsonb_build_object('price', r.total_paid));
      ELSE
        -- H1: wallet debit (written after delivery), Hubtel wallet debit, gateway payment (one probe each)
        IF r.user_id IS NOT NULL THEN
          v_paid := EXISTS (SELECT 1 FROM public.transactions t
                             WHERE t.user_id = r.user_id AND t.type = 'debit' AND t.source = 'results_checker_purchase' AND t.reference_id = r.id::text);
        ELSE
          v_paid := EXISTS (SELECT 1 FROM public.transactions t
                             WHERE t.type = 'debit' AND t.source = 'results_checker_purchase' AND t.reference_id = r.id::text);
        END IF;
        IF NOT v_paid THEN
          v_paid := EXISTS (SELECT 1 FROM public.hubtel_wallet_payments w
                             WHERE w.order_table = 'results_checker_orders' AND w.order_id = r.id AND w.state IN ('debited', 'fulfilled'));
        END IF;
        IF NOT v_paid THEN
          v_paid := EXISTS (SELECT 1 FROM public.wallet_payments w WHERE w.order_id = r.id AND w.status = 'completed');
        END IF;
        IF NOT v_paid THEN
          v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a WHERE a.order_id = r.id AND a.status = 'completed');
        END IF;
        IF NOT v_paid THEN
          v_paid := EXISTS (SELECT 1 FROM public.hubtel_transactions h
                             WHERE h.order_table = 'results_checker_orders' AND h.order_id = r.id AND (h.paid_at IS NOT NULL OR coalesce(h.amount_paid, 0) > 0));
        END IF;
        IF NOT v_paid THEN
          IF r.channel LIKE 'whatsapp%' AND r.payment_status = 'completed' THEN
            -- WhatsApp-shop MoMo charges use reference = order id and leave no payment_attempts row, and this table has no gateway-id
            -- column, so there is no durable trace to check: unknown, never fail
            v_h1 := public.fraud_guard_v('unknown', 'no durable gateway trace', jsonb_build_object('price', r.total_paid));
          ELSE
            v_h1 := public.fraud_guard_v('fail', 'no payment found', jsonb_build_object('price', r.total_paid));
          END IF;
        END IF;
        -- H2 is not evaluated for results checkers in R1
      END IF;
    END IF;

    v_res := public.fraud_guard_settle('results_checker_orders', v_id, r.user_id, v_h1, v_h2, v_h4, v_h5);
    v_f := v_f + (v_res ->> 'fails')::int; v_e := v_e + (v_res ->> 'exempt')::int;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

-- ============ afa_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_afa_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_res jsonb;
  v_h1 jsonb; v_h2 jsonb; v_h4 jsonb; v_h5 jsonb;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT x.id, x.user_id, x.transaction_code, x.amount, x.status, public.lb_ts(x.created_at) AS ts
      FROM public.afa_orders x
     WHERE public.lb_ts(x.created_at) >= v_from_ts
       AND public.lb_ts(x.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(x.created_at), x.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(x.created_at), x.id::text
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

      IF coalesce(r.amount, 0) <= 0 THEN
        v_h5 := public.fraud_guard_v('fail', 'zero price', jsonb_build_object('price', r.amount));
      ELSE
        -- H1: the afa_registration debit carries the order's transaction_code as its reference (user_id is NOT NULL on this table)
        IF NOT EXISTS (SELECT 1 FROM public.transactions t
                        WHERE t.user_id = r.user_id AND t.type = 'debit' AND t.source = 'afa_registration' AND t.reference_id = r.transaction_code) THEN
          v_h1 := public.fraud_guard_v('fail', 'no payment found', jsonb_build_object('price', r.amount));
        END IF;
        -- H2 is not evaluated for AFA in R1
      END IF;
    END IF;

    v_res := public.fraud_guard_settle('afa_orders', v_id, r.user_id, v_h1, v_h2, v_h4, v_h5);
    v_f := v_f + (v_res ->> 'fails')::int; v_e := v_e + (v_res ->> 'exempt')::int;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

-- ============ ussd_afa_orders ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_ussd_afa_orders(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_owner uuid; v_res jsonb;
  v_h1 jsonb; v_h2 jsonb; v_h4 jsonb; v_h5 jsonb;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT x.id, x.shop_id, x.amount, x.paystack_reference, x.order_status, x.payment_status, public.lb_ts(x.created_at) AS ts
      FROM public.ussd_afa_orders x
     WHERE public.lb_ts(x.created_at) >= v_from_ts
       AND public.lb_ts(x.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(x.created_at), x.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(x.created_at), x.id::text
     LIMIT v_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;
    v_h1 := NULL; v_h2 := NULL; v_h4 := NULL; v_h5 := NULL; v_owner := NULL;

    IF NOT (r.payment_status = 'completed' AND r.order_status IN ('processing', 'completed')) THEN
      NULL;
    ELSIF coalesce(r.amount, 0) <= 0 THEN
      v_h5 := public.fraud_guard_v('fail', 'zero price', jsonb_build_object('price', r.amount));
    ELSE
      -- storefront orders carry the shop; its owner is the event's user and H4 applies to them
      IF r.shop_id IS NOT NULL THEN
        SELECT us.user_id INTO v_owner FROM public.user_shops us WHERE us.id = r.shop_id;
        IF v_owner IS NOT NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = v_owner AND u.is_suspended IS TRUE) THEN
          v_h4 := public.fraud_guard_v('fail', 'suspended buyer');
        END IF;
      END IF;

      -- H1: gateway only, one probe each. paystack_reference is NOT evidence: lib/ussd/handlers/afa.ts:211-213 stamps it right after
      -- the charge starts, before any payment, so it only repeats payment_status. No AFA writer inserts payment_attempts.
      v_paid := EXISTS (SELECT 1 FROM public.hubtel_payments h WHERE h.internal_reference = r.id::text AND h.status = 'paid');
      IF NOT v_paid THEN
        v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a WHERE a.reference = r.id::text AND a.status = 'completed');
      END IF;
      IF NOT v_paid AND r.paystack_reference IS NOT NULL THEN
        v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a WHERE a.reference = r.paystack_reference AND a.status = 'completed');
      END IF;
      IF NOT v_paid THEN
        v_paid := EXISTS (SELECT 1 FROM public.hubtel_transactions h
                           WHERE h.order_table = 'ussd_afa_orders' AND h.order_id = r.id AND (h.paid_at IS NOT NULL OR coalesce(h.amount_paid, 0) > 0));
      END IF;
      IF NOT v_paid THEN
        -- a Paystack-paid AFA order leaves no durable trace we can check, so this is unknown (opens no case), never fail
        v_h1 := public.fraud_guard_v('unknown', 'no durable gateway trace', jsonb_build_object('price', r.amount));
      END IF;
      -- H2 is not evaluated for USSD AFA in R1
    END IF;

    v_res := public.fraud_guard_settle('ussd_afa_orders', v_id, v_owner, v_h1, v_h2, v_h4, v_h5);
    v_f := v_f + (v_res ->> 'fails')::int; v_e := v_e + (v_res ->> 'exempt')::int;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

-- ============ ussd_shop_token_purchases ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_ussd_shop_token_purchases(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_owner uuid; v_res jsonb;
  v_h1 jsonb; v_h2 jsonb; v_h5 jsonb;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT x.id, x.shop_code_id, x.shop_id, x.amount_paid, x.payment_method, x.payment_status, x.paystack_reference,
           public.lb_ts(x.created_at) AS ts
      FROM public.ussd_shop_token_purchases x
     WHERE public.lb_ts(x.created_at) >= v_from_ts
       AND public.lb_ts(x.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(x.created_at), x.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(x.created_at), x.id::text
     LIMIT v_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;
    v_h1 := NULL; v_h2 := NULL; v_h5 := NULL;

    IF r.payment_status IS DISTINCT FROM 'completed' THEN
      NULL;
    ELSIF r.payment_method = 'manual' THEN
      v_h1 := public.fraud_guard_v('exempt', 'admin grant');
    ELSIF r.payment_method = 'free' THEN
      v_h1 := public.fraud_guard_v('exempt', 'free');
    ELSIF coalesce(r.amount_paid, 0) <= 0 AND r.payment_method = 'wallet' THEN
      -- a completed zero-amount activation is a free one (the activation fee defaults to 0); H1/H5 do not apply to token purchases
      v_h1 := public.fraud_guard_v('exempt', 'free');
    ELSE
      -- H1: the owner's wallet debit (reference is the shop code id), or a completed gateway payment (one probe each)
      SELECT us.user_id INTO v_owner FROM public.user_shops us WHERE us.id = r.shop_id;
      IF v_owner IS NOT NULL THEN
        v_paid := EXISTS (SELECT 1 FROM public.transactions t
                           WHERE t.user_id = v_owner AND t.type = 'debit' AND t.source = 'ussd_shop_activation' AND t.reference_id = r.shop_code_id::text);
        IF NOT v_paid THEN
          v_paid := EXISTS (SELECT 1 FROM public.transactions t
                             WHERE t.user_id = v_owner AND t.type = 'debit' AND t.source = 'whatsapp_shop_activation' AND t.reference_id = r.shop_code_id::text);
        END IF;
      ELSE
        -- the shop (and so the payer) is gone: look for the debit under any user
        v_paid := EXISTS (SELECT 1 FROM public.transactions t
                           WHERE t.type = 'debit' AND t.source = 'ussd_shop_activation' AND t.reference_id = r.shop_code_id::text);
        IF NOT v_paid THEN
          v_paid := EXISTS (SELECT 1 FROM public.transactions t
                             WHERE t.type = 'debit' AND t.source = 'whatsapp_shop_activation' AND t.reference_id = r.shop_code_id::text);
        END IF;
      END IF;
      IF NOT v_paid AND r.paystack_reference IS NOT NULL THEN
        v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a WHERE a.reference = r.paystack_reference AND a.status = 'completed');
      END IF;
      IF NOT v_paid AND r.paystack_reference IS NOT NULL THEN
        v_paid := EXISTS (SELECT 1 FROM public.wallet_payments w WHERE w.reference = r.paystack_reference AND w.status = 'completed');
      END IF;
      IF NOT v_paid THEN
        v_paid := EXISTS (SELECT 1 FROM public.wallet_payments w WHERE w.order_id = r.id AND w.status = 'completed');
      END IF;
      IF NOT v_paid THEN
        v_paid := EXISTS (SELECT 1 FROM public.payment_attempts a WHERE a.order_id = r.id AND a.status = 'completed');
      END IF;
      IF NOT v_paid THEN
        v_h1 := public.fraud_guard_v('fail', 'no payment found', jsonb_build_object('price', r.amount_paid));
      END IF;
      -- H2 is not evaluated for token purchases in R1
    END IF;

    v_res := public.fraud_guard_settle('ussd_shop_token_purchases', v_id, NULL, v_h1, v_h2, NULL, v_h5);
    v_f := v_f + (v_res ->> 'fails')::int; v_e := v_e + (v_res ->> 'exempt')::int;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

-- ============ user_subscriptions ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_user_subscriptions(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_paid boolean; v_found boolean; v_wamt numeric; v_wfee numeric; v_net numeric; v_floor numeric; v_res jsonb;
  v_h1 jsonb; v_h2 jsonb; v_h4 jsonb; v_h5 jsonb;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT x.id, x.user_id, x.plan_id, x.amount_paid, x.payment_reference, x.status, public.lb_ts(x.created_at) AS ts
      FROM public.user_subscriptions x
     WHERE public.lb_ts(x.created_at) >= v_from_ts
       AND public.lb_ts(x.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(x.created_at), x.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(x.created_at), x.id::text
     LIMIT v_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;
    v_h1 := NULL; v_h2 := NULL; v_h4 := NULL; v_h5 := NULL;

    IF r.status IS DISTINCT FROM 'active' THEN
      NULL;
    ELSIF r.plan_id IS NULL AND coalesce(r.amount_paid, 0) = 0 THEN
      -- a leaderboard dealer prize has no plan and no payment; it is only legitimate when a role_upgrade delivery exists for the user
      IF r.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.leaderboard_deliveries d WHERE d.user_id = r.user_id AND d.prize_type = 'role_upgrade') THEN
        v_h1 := public.fraud_guard_v('exempt', 'prize');
      ELSE
        v_h1 := public.fraud_guard_v('fail', 'no payment found', jsonb_build_object('price', 0));
      END IF;
    ELSE
      IF r.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.id = r.user_id AND u.is_suspended IS TRUE) THEN
        v_h4 := public.fraud_guard_v('fail', 'suspended buyer');
      END IF;

      IF coalesce(r.amount_paid, 0) <= 0 THEN
        v_h5 := public.fraud_guard_v('fail', 'zero price', jsonb_build_object('price', r.amount_paid));
      ELSE
        -- H1: the gateway payment whose reference the subscription stored (wallet_payments, else a paid Hubtel payment)
        v_found := false; v_paid := false;
        IF r.payment_reference IS NOT NULL THEN
          SELECT w.amount, w.fee INTO v_wamt, v_wfee
            FROM public.wallet_payments w WHERE w.reference = r.payment_reference AND w.status = 'completed' LIMIT 1;
          v_found := FOUND;
          v_paid := v_found;
          IF NOT v_paid THEN
            v_paid := EXISTS (SELECT 1 FROM public.hubtel_payments h WHERE h.reference = r.payment_reference AND h.status = 'paid');
          END IF;
        END IF;
        IF NOT v_paid THEN
          v_h1 := public.fraud_guard_v('fail', 'no payment found', jsonb_build_object('price', r.amount_paid));
        END IF;

        -- H2: only with wallet_payments evidence and a plan: what was paid, net of the gateway fee, must cover the plan price
        IF v_found AND r.plan_id IS NOT NULL AND v_wamt IS NOT NULL THEN
          SELECT p.price INTO v_floor FROM public.subscription_plans p WHERE p.id = r.plan_id;
          v_net := v_wamt - coalesce(v_wfee, 0);
          IF v_floor IS NOT NULL AND v_net < v_floor - 0.01 THEN
            v_h2 := public.fraud_guard_v('fail', 'below admin price',
                      jsonb_build_object('paid', v_net, 'floor', v_floor, 'floor_basis', 'current'));
          END IF;
        END IF;
      END IF;
    END IF;

    v_res := public.fraud_guard_settle('user_subscriptions', v_id, r.user_id, v_h1, v_h2, v_h4, v_h5);
    v_f := v_f + (v_res ->> 'fails')::int; v_e := v_e + (v_res ->> 'exempt')::int;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_airtime_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_airtime_orders(timestamptz, text, int) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_hubtel_bill_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_hubtel_bill_orders(timestamptz, text, int) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_results_checker_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_results_checker_orders(timestamptz, text, int) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_afa_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_afa_orders(timestamptz, text, int) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_ussd_afa_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_ussd_afa_orders(timestamptz, text, int) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_ussd_shop_token_purchases(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_ussd_shop_token_purchases(timestamptz, text, int) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_user_subscriptions(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_user_subscriptions(timestamptz, text, int) TO service_role;

COMMIT;
