-- 0211_fraud_guard_bots_payment_link.sql
-- Fraud Guard R1 (watch-only), release fix: the hubtel_data_orders evaluator (0208) did not know the Hubtel USSD bot payment trace,
-- so every paid bot bundle was an H1 "no payment found" (89 of 160 rows in the first prod timing run, 2026-12-04).
-- Bot orders (channel 'bots', no user, no wallet debit) are paid through hubtel_transactions:
--   * a single order: hubtel_transactions.order_id = the order id;
--   * a Special group: ONE hubtel_transactions row points at one child (order_id), and every child carries the same
--     payment_reference = hubtel_transactions.hubtel_order_id. A sibling's paid row counts only when that row's order is in the SAME
--     special group, so one paid Hubtel order cannot vouch for unrelated rows.
-- Only paid rows (paid_at IS NOT NULL) of order_table 'hubtel_data_orders' count.
-- This is 0208's function with that one H1 step added; everything else is unchanged. Functions only, service role only.
--
-- PRE-CHECK:  select to_regprocedure('public.fraud_guard_eval_hubtel_data_orders(timestamptz,text,int)');   -- NOT NULL (0208 applied)
-- VERIFY:     select prosrc ilike '%hubtel_order_id%' from pg_proc where proname = 'fraud_guard_eval_hubtel_data_orders';  -- true

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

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
        -- 0211: Hubtel USSD (bot) payment. The order's own paid row, or, for a Special group, the paid row of a sibling in the SAME
        -- group whose hubtel_order_id equals this child's payment_reference.
        IF NOT v_paid THEN
          v_paid := EXISTS (SELECT 1 FROM public.hubtel_transactions h
                             WHERE h.order_table = 'hubtel_data_orders' AND h.order_id = r.id AND h.paid_at IS NOT NULL);
        END IF;
        IF NOT v_paid AND r.special_group_id IS NOT NULL AND r.payment_reference IS NOT NULL THEN
          v_paid := EXISTS (SELECT 1 FROM public.hubtel_transactions h
                              JOIN public.hubtel_data_orders s ON s.id = h.order_id
                             WHERE h.order_table = 'hubtel_data_orders' AND h.hubtel_order_id = r.payment_reference
                               AND h.paid_at IS NOT NULL AND s.special_group_id = r.special_group_id);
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

REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_hubtel_data_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_hubtel_data_orders(timestamptz, text, int) TO service_role;

COMMIT;
