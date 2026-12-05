-- 0214_fraud_guard_bill_and_wa_shop_links.sql
-- Fraud Guard R1 (watch-only), first-night fixes for two false H1 "no payment found" signals (2026-12-04/05):
--   1. hubtel_bill_orders (0209): a bill paid through Hubtel USSD (bot) keeps its proof in hubtel_transactions
--      (order_table 'hubtel_bill_orders', order_id = the bill id, paid_at set). The rule never read that table.
--   2. ussd_shop_orders (0208): an order from the WhatsApp shop bot (channel 'whatsapp_shop') is confirmed by the signed Paystack
--      webhook, but that path writes no payment_attempts row (known writer gap), so nothing durable proves the money. With a
--      paystack_reference and no other trace it is now H1 'unknown' / 'no durable gateway trace' (watch-only, opens no case),
--      the same verdict 0209 gives WhatsApp results-checker and AFA rows. No reference, or any other channel, still fails.
-- Both functions are copies of the live ones with only those steps added (the ussd_shop SELECT also reads o.channel).
-- Functions only, service role only.
-- APPLIED on prod 2026-12-05 under the working number 0213 (renumbered after 0213_kuntanii_report_requests landed); the live
-- function bodies carry "0213:" comments. Re-running this file is safe (CREATE OR REPLACE), but it is not needed.
--
-- PRE-CHECK:  select to_regprocedure('public.fraud_guard_eval_hubtel_bill_orders(timestamptz,text,int)'),
--                    to_regprocedure('public.fraud_guard_eval_ussd_shop_orders(timestamptz,text,int)');   -- both NOT NULL
-- VERIFY:     select proname, prosrc ilike '%hubtel_bill_orders''%' or prosrc ilike '%whatsapp_shop%' from pg_proc
--             where proname in ('fraud_guard_eval_hubtel_bill_orders','fraud_guard_eval_ussd_shop_orders');   -- true, true

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ============ hubtel_bill_orders (0209 + Hubtel USSD proof) ============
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
        -- 0214: Hubtel USSD (bot) payment, the bill's own paid hubtel_transactions row
        IF NOT v_paid THEN
          v_paid := EXISTS (SELECT 1 FROM public.hubtel_transactions h
                             WHERE h.order_table = 'hubtel_bill_orders' AND h.order_id = r.id AND h.paid_at IS NOT NULL);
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

-- ============ ussd_shop_orders (0208 + WhatsApp-shop 'unknown') ============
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
    SELECT o.id, o.amount, o.package_id, o.paystack_reference, o.order_status, o.payment_status, o.channel, public.lb_ts(o.created_at) AS ts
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
      IF NOT v_paid AND r.channel = 'whatsapp_shop' AND r.paystack_reference IS NOT NULL THEN
        -- 0214: the WhatsApp shop bot's Paystack path writes no payment_attempts row; nothing durable to check, so watch-only 'unknown'
        v_h1 := public.fraud_guard_v('unknown', 'no durable gateway trace', jsonb_build_object('price', r.amount));
      ELSIF NOT v_paid THEN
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

REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_hubtel_bill_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_hubtel_bill_orders(timestamptz, text, int) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_ussd_shop_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_ussd_shop_orders(timestamptz, text, int) TO service_role;

COMMIT;
