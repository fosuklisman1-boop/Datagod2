-- 0210_fraud_guard_rules_credits.sql
-- Fraud Guard R1 (watch-only), Task 4: wallet-credit rules (C1-C7), the double-value rule (H3) and the role-change rule (R1).
-- fraud_guard_eval_credits(p_after_ts, p_after_id, p_limit) walks transactions rows of type credit/admin_credit with the same contract as
-- 0208/0209: window lb_ts(created_at) in [now() - 26 hours, now() - 10 minutes), keyset (lb_ts(created_at), id::text), limit clamped to 1..1000,
-- returns {"evaluated","fails","exempt","next_ts","next_id","done"}. It records what WOULD be held through fraud_guard_record (0207), clears
-- verdicts that no longer hold (fraud_guard_clear) and closes the shadow case when nothing fails any more. Nothing blocks anyone.
--   C1 wallet_topup: a completed wallet_payments row for the same user and reference, credit <= amount_received - fee (amount_received is
--      only stamped by the webhook and the verify route, so the gross amount stands in when it is NULL)
--   C2 refunds: order_refund, bill_refund, standard_bundle_refund, results_checker_refund, results_check_refund, airtime_refund,
--      refund_clawback_undo, sms_refund, wallet_debit_refund: each is proven by the row the real writer leaves (see the branches); airtime_refund twice = fail
--   C3 admin_operation: an admin_audit_log wallet_credit row for the user within 5 minutes
--   C4 leaderboard_prize: a leaderboard_deliveries row for the result named in the reference
--   C5 momo_claim: a momo_transactions row claimed by the user for the txid in the reference
--   C6 debt_recovery: the shop order named in the reference exists
--   C7 any other source: fail 'unknown credit source'
--   H3 a refund credit whose order is still completed: fail 'refunded but delivered'. The subject is the ORDER (table + id); it is cleared
--      when the order later stops being completed.
-- Credits whose own status is 'failed' (payment-cleanup logs failed top-ups as type credit) moved no money: they are not evaluated and clear.
-- fraud_guard_eval_roles(p_limit) evaluates fraud_guard_role_changes rows (0207 trigger log) that are at least 10 minutes old and not yet
-- evaluated, oldest first, FOR UPDATE SKIP LOCKED, and stamps evaluated_at. R1 passes when a source explains the change; otherwise it records
-- R1 fail 'role change without a source' on subject (fraud_guard_role_changes, <row id>).
-- Event detail carries numbers and flags only, never a phone, name or email.
-- Reuses the helpers 0207/0208 define (fraud_guard_record, fraud_guard_clear, fraud_guard_close_case, fraud_guard_v); adds the helper
-- fraud_guard_order_status and the two evaluators. Functions only: no tables, no column changes. Service role only.
-- Query shape is meant for the Task 13 indexes: native uuid compares, one probe per EXISTS, OR lookups split into separate probes,
-- transactions probes scoped by user_id where the payer is known.
--
-- PRE-CHECK:  select to_regprocedure('public.fraud_guard_settle(text,text,uuid,jsonb,jsonb,jsonb,jsonb)');  -- NOT NULL (0208 applied)
-- VERIFY:     select proname from pg_proc where proname in ('fraud_guard_eval_credits','fraud_guard_eval_roles','fraud_guard_order_status');  -- 3 rows

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ============ helper: current status of an order row ============
-- Which column holds the status differs per table (order_status on the shop/USSD tables, status on the others). NULL = no such order.
CREATE OR REPLACE FUNCTION public.fraud_guard_order_status(p_table text, p_id uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  v_s text;
BEGIN
  IF p_id IS NULL THEN RETURN NULL; END IF;
  IF p_table = 'shop_orders' THEN
    SELECT o.order_status INTO v_s FROM public.shop_orders o WHERE o.id = p_id;
  ELSIF p_table = 'ussd_orders' THEN
    SELECT o.order_status INTO v_s FROM public.ussd_orders o WHERE o.id = p_id;
  ELSIF p_table = 'ussd_shop_orders' THEN
    SELECT o.order_status INTO v_s FROM public.ussd_shop_orders o WHERE o.id = p_id;
  ELSIF p_table = 'orders' THEN
    SELECT o.status INTO v_s FROM public.orders o WHERE o.id = p_id;
  ELSIF p_table = 'api_orders' THEN
    SELECT o.status INTO v_s FROM public.api_orders o WHERE o.id = p_id;
  ELSIF p_table = 'airtime_orders' THEN
    SELECT o.status INTO v_s FROM public.airtime_orders o WHERE o.id = p_id;
  ELSIF p_table = 'hubtel_bill_orders' THEN
    SELECT o.status INTO v_s FROM public.hubtel_bill_orders o WHERE o.id = p_id;
  ELSIF p_table = 'hubtel_data_orders' THEN
    SELECT o.status INTO v_s FROM public.hubtel_data_orders o WHERE o.id = p_id;
  ELSIF p_table = 'results_checker_orders' THEN
    SELECT o.status INTO v_s FROM public.results_checker_orders o WHERE o.id = p_id;
  END IF;
  RETURN v_s;
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_order_status(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_order_status(text, uuid) TO service_role;

-- ============ wallet credits (C1-C7) and double value (H3) ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_credits(p_after_ts timestamptz, p_after_id text, p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  x record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_from_ts timestamptz := now() - interval '26 hours';
  v_from_id text := '';
  v_n int := 0; v_f int := 0; v_e int := 0;
  v_ts timestamptz; v_id text;
  v_re CONSTANT text := '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  v_rule text;
  v_c jsonb;
  v_h3 jsonb;
  v_o_table text; v_o_id uuid; v_o_status text;
  v_uid text; v_code text;
BEGIN
  IF p_after_ts IS NOT NULL AND p_after_ts >= v_from_ts THEN v_from_ts := p_after_ts; v_from_id := coalesce(p_after_id, ''); END IF;
  FOR r IN
    SELECT t.id, t.user_id, t.type, t.source, t.reference_id, t.amount, t.status, public.lb_ts(t.created_at) AS ts
      FROM public.transactions t
     WHERE t.type IN ('credit', 'admin_credit')
       AND public.lb_ts(t.created_at) >= v_from_ts
       AND public.lb_ts(t.created_at) <  now() - interval '10 minutes'
       AND (public.lb_ts(t.created_at), t.id::text) > (v_from_ts, v_from_id)
     ORDER BY public.lb_ts(t.created_at), t.id::text
     LIMIT v_limit
  LOOP
    v_n := v_n + 1; v_ts := r.ts; v_id := r.id::text;
    v_c := NULL; v_h3 := NULL; v_o_table := NULL; v_o_id := NULL; v_o_status := NULL;
    -- the rule follows the source alone, so a row that later turns 'failed' still has its stale verdict cleared
    v_rule := CASE
      WHEN r.source = 'wallet_topup' THEN 'C1'
      WHEN r.source IN ('order_refund', 'bill_refund', 'standard_bundle_refund', 'results_checker_refund', 'results_check_refund',
                        'airtime_refund', 'refund_clawback_undo', 'sms_refund', 'wallet_debit_refund') THEN 'C2'
      WHEN r.source = 'admin_operation' THEN 'C3'
      WHEN r.source = 'leaderboard_prize' THEN 'C4'
      WHEN r.source = 'momo_claim' THEN 'C5'
      WHEN r.source = 'debt_recovery' THEN 'C6'
      ELSE 'C7' END;

    IF coalesce(r.status, 'completed') = 'failed' THEN
      NULL; -- a failed top-up log line, no money moved: nothing to prove, stale verdicts are cleared
    ELSIF r.source = 'wallet_topup' THEN
      v_rule := 'C1';
      SELECT wp.amount_received, wp.amount, wp.fee INTO x
        FROM public.wallet_payments wp
       WHERE wp.reference = r.reference_id AND wp.status = 'completed' AND wp.user_id = r.user_id;
      IF NOT FOUND THEN
        v_c := public.fraud_guard_v('fail', 'no completed payment', jsonb_build_object('amount', r.amount));
      ELSIF r.amount > coalesce(x.amount_received, x.amount) - coalesce(x.fee, 0) + 0.01 THEN
        v_c := public.fraud_guard_v('fail', 'credited more than received',
                 jsonb_build_object('amount', r.amount, 'received', coalesce(x.amount_received, x.amount), 'fee', coalesce(x.fee, 0),
                                    'received_basis', CASE WHEN x.amount_received IS NULL THEN 'gross' ELSE 'gateway' END));
      END IF;

    ELSIF r.source IN ('order_refund', 'bill_refund', 'standard_bundle_refund', 'results_checker_refund', 'results_check_refund',
                       'airtime_refund', 'refund_clawback_undo', 'sms_refund', 'wallet_debit_refund') THEN
      v_rule := 'C2';

      IF r.source = 'order_refund' THEN
        -- REFUND_<order_refunds.id>, written by credit_wallet_safely after the refund row exists (lib/refunds/gateways/wallet.ts)
        v_uid := substring(r.reference_id from '^REFUND_(' || v_re || ')$');
        IF v_uid IS NULL THEN
          v_c := public.fraud_guard_v('fail', 'unrecognised reference');
        ELSE
          SELECT orf.status, orf.amount, orf.wallet_user_id, orf.order_table, orf.order_id INTO x
            FROM public.order_refunds orf WHERE orf.id = v_uid::uuid;
          IF NOT FOUND THEN
            v_c := public.fraud_guard_v('fail', 'no refund record');
          ELSE
            v_o_table := x.order_table; v_o_id := x.order_id;
            IF x.status <> 'completed' THEN
              v_c := public.fraud_guard_v('fail', 'refund record not completed');
            ELSIF x.wallet_user_id IS DISTINCT FROM r.user_id THEN
              v_c := public.fraud_guard_v('fail', 'refund paid to another wallet');
            ELSIF r.amount > x.amount + 0.01 THEN
              v_c := public.fraud_guard_v('fail', 'refund exceeds record', jsonb_build_object('amount', r.amount, 'refunded', x.amount));
            END IF;
          END IF;
        END IF;

      ELSIF r.source = 'bill_refund' THEN
        -- bill-refund-<hubtel_bill_orders.id>: the credit comes first, then the order flips failed -> refunded
        v_uid := substring(r.reference_id from '^bill-refund-(' || v_re || ')$');
        IF v_uid IS NULL THEN
          v_c := public.fraud_guard_v('fail', 'unrecognised reference');
        ELSE
          SELECT o.user_id, o.status, coalesce(o.paid_amount, o.amount) AS paid INTO x FROM public.hubtel_bill_orders o WHERE o.id = v_uid::uuid;
          IF NOT FOUND THEN
            v_c := public.fraud_guard_v('fail', 'no order');
          ELSE
            v_o_table := 'hubtel_bill_orders'; v_o_id := v_uid::uuid;
            IF x.user_id IS DISTINCT FROM r.user_id THEN
              v_c := public.fraud_guard_v('fail', 'refund paid to another user');
            ELSIF x.status IN ('pending', 'processing') THEN
              v_c := public.fraud_guard_v('fail', 'order not failed');
            ELSIF r.amount > x.paid + 0.01 THEN
              v_c := public.fraud_guard_v('fail', 'refund exceeds order', jsonb_build_object('amount', r.amount, 'paid', x.paid));
            END IF;
          END IF;
        END IF;

      ELSIF r.source = 'standard_bundle_refund' THEN
        -- data-refund-<hubtel_data_orders.id>, written by both the Hubtel adapter and the admin refund route
        v_uid := substring(r.reference_id from '^data-refund-(' || v_re || ')$');
        IF v_uid IS NULL THEN
          v_c := public.fraud_guard_v('fail', 'unrecognised reference');
        ELSE
          SELECT o.user_id, o.status, coalesce(o.paid_amount, o.amount) AS paid INTO x FROM public.hubtel_data_orders o WHERE o.id = v_uid::uuid;
          IF NOT FOUND THEN
            v_c := public.fraud_guard_v('fail', 'no order');
          ELSE
            v_o_table := 'hubtel_data_orders'; v_o_id := v_uid::uuid;
            IF x.user_id IS DISTINCT FROM r.user_id THEN
              v_c := public.fraud_guard_v('fail', 'refund paid to another user');
            ELSIF x.status IN ('pending', 'processing') THEN
              v_c := public.fraud_guard_v('fail', 'order not failed');
            ELSIF r.amount > x.paid + 0.01 THEN
              v_c := public.fraud_guard_v('fail', 'refund exceeds order', jsonb_build_object('amount', r.amount, 'paid', x.paid));
            END IF;
          END IF;
        END IF;

      ELSIF r.source = 'airtime_refund' THEN
        -- the admin airtime routes write the ledger row by hand with reference_id = airtime_orders.id
        v_uid := substring(r.reference_id from '^(' || v_re || ')$');
        IF v_uid IS NULL THEN
          v_c := public.fraud_guard_v('fail', 'unrecognised reference');
        ELSE
          SELECT o.user_id, o.status, o.total_paid INTO x FROM public.airtime_orders o WHERE o.id = v_uid::uuid;
          IF FOUND THEN
            v_o_table := 'airtime_orders'; v_o_id := v_uid::uuid;
          END IF;
          IF (SELECT count(*) FROM public.transactions t2
               WHERE t2.type = 'credit' AND t2.source = 'airtime_refund' AND t2.reference_id = r.reference_id) > 1 THEN
            v_c := public.fraud_guard_v('fail', 'refunded twice');
          ELSIF v_o_table IS NULL THEN
            v_c := public.fraud_guard_v('fail', 'no order');
          ELSIF x.user_id IS DISTINCT FROM r.user_id THEN
            v_c := public.fraud_guard_v('fail', 'refund paid to another user');
          ELSIF x.status IN ('pending', 'processing') THEN
            v_c := public.fraud_guard_v('fail', 'order not failed');
          ELSIF r.amount > coalesce(x.total_paid, 0) + 0.01 THEN
            v_c := public.fraud_guard_v('fail', 'refund exceeds order', jsonb_build_object('amount', r.amount, 'paid', x.total_paid));
          END IF;
        END IF;

      ELSIF r.source = 'results_checker_refund' THEN
        -- refund-<reference_code> (refund-<order id> when the code could not be read)
        v_code := substring(r.reference_id from '^refund-(.+)$');
        IF v_code IS NULL THEN
          v_c := public.fraud_guard_v('fail', 'unrecognised reference');
        ELSE
          SELECT o.id, o.user_id, o.status, o.total_paid INTO x FROM public.results_checker_orders o WHERE o.reference_code = v_code;
          IF NOT FOUND AND v_code ~ ('^' || v_re || '$') THEN
            SELECT o.id, o.user_id, o.status, o.total_paid INTO x FROM public.results_checker_orders o WHERE o.id = v_code::uuid;
          END IF;
          IF NOT FOUND THEN
            v_c := public.fraud_guard_v('fail', 'no order');
          ELSE
            v_o_table := 'results_checker_orders'; v_o_id := x.id;
            IF x.user_id IS DISTINCT FROM r.user_id THEN
              v_c := public.fraud_guard_v('fail', 'refund paid to another user');
            ELSIF x.status IN ('pending', 'processing') THEN
              v_c := public.fraud_guard_v('fail', 'order not failed');
            ELSIF r.amount > coalesce(x.total_paid, 0) + 0.01 THEN
              v_c := public.fraud_guard_v('fail', 'refund exceeds order', jsonb_build_object('amount', r.amount, 'paid', x.total_paid));
            END IF;
          END IF;
        END IF;

      ELSIF r.source = 'results_check_refund' THEN
        -- refund-<payment reference>, written only when creating the results_check_requests row FAILED, so an honest refund leaves no row:
        -- no trace is 'unknown' (opens no case), never a fail
        v_code := substring(r.reference_id from '^refund-(.+)$');
        IF v_code IS NULL THEN
          v_c := public.fraud_guard_v('fail', 'unrecognised reference');
        ELSIF NOT EXISTS (SELECT 1 FROM public.results_check_requests q WHERE q.payment_reference = v_code AND q.user_id = r.user_id) THEN
          v_c := public.fraud_guard_v('unknown', 'no durable trace of this refund', jsonb_build_object('amount', r.amount));
        ELSE
          -- the writer only refunds when the request insert failed, so a request row means the refund does not belong
          v_c := public.fraud_guard_v('unknown', 'refund despite request row', jsonb_build_object('amount', r.amount));
        END IF;

      ELSIF r.source = 'refund_clawback_undo' THEN
        -- REFUND_CLAWBACK_UNDO_<refund id>_<shop id> restores a wallet debit written as REFUND_CLAWBACK_<refund id>_<shop id> (source refund_clawback)
        v_code := substring(r.reference_id from '^REFUND_CLAWBACK_UNDO_(' || v_re || '_' || v_re || ')$');
        IF v_code IS NULL THEN
          v_c := public.fraud_guard_v('fail', 'unrecognised reference');
        ELSIF NOT EXISTS (SELECT 1 FROM public.transactions d
                           WHERE d.user_id = r.user_id AND d.type = 'debit' AND d.reference_id = 'REFUND_CLAWBACK_' || v_code
                             AND d.source = 'refund_clawback' AND d.amount + 0.01 >= r.amount) THEN
          v_c := public.fraud_guard_v('fail', 'no matching clawback', jsonb_build_object('amount', r.amount));
        END IF;

      ELSIF r.source = 'wallet_debit_refund' THEN
        -- refund-wallet-debit-<shop order id>-<attempt uuid>, written by /api/wallet/debit ONLY when the wallet_debit ledger row failed after
        -- the wallet was debited, so an honest refund has NO wallet_debit row (never a fail, opens no case): the proof is that the credited
        -- user owns the order's paying shop (shop_orders.shop_id, the shop the sub-agent buys stock for) and the refund is at most the
        -- order total. A wallet_debit row that does exist for the order means the refund does not belong: unknown.
        -- H3 does not apply: the refunded order was never completed.
        v_uid := substring(r.reference_id from '^refund-wallet-debit-(' || v_re || ')-' || v_re || '$');
        IF v_uid IS NULL THEN
          v_c := public.fraud_guard_v('fail', 'unrecognised reference');
        ELSE
          SELECT o.shop_id, o.total_price INTO x FROM public.shop_orders o WHERE o.id = v_uid::uuid;
          IF NOT FOUND THEN
            v_c := public.fraud_guard_v('fail', 'no order');
          ELSIF NOT EXISTS (SELECT 1 FROM public.user_shops s WHERE s.id = x.shop_id AND s.user_id = r.user_id) THEN
            v_c := public.fraud_guard_v('fail', 'refund to a non-owner', jsonb_build_object('amount', r.amount));
          ELSIF r.amount > coalesce(x.total_price, 0) + 0.01 THEN
            v_c := public.fraud_guard_v('fail', 'refund exceeds order', jsonb_build_object('amount', r.amount, 'total', x.total_price));
          ELSIF EXISTS (SELECT 1 FROM public.transactions d
                         WHERE d.user_id = r.user_id AND d.type = 'debit' AND d.source = 'wallet_debit' AND d.reference_id = v_uid) THEN
            v_c := public.fraud_guard_v('unknown', 'refund despite debit row', jsonb_build_object('amount', r.amount));
          ELSE
            v_c := public.fraud_guard_v('unknown', 'refund after failed debit record', jsonb_build_object('amount', r.amount));
          END IF;
        END IF;

      ELSE
        -- sms_refund: sms-refund-<wallet reference>, valid only when the SMS units for that wallet purchase were never issued
        -- (sms_unit_transactions.ref is the wallet reference). No code path writes this source today.
        v_code := substring(r.reference_id from '^sms-refund-(.+)$');
        IF v_code IS NULL THEN
          v_c := public.fraud_guard_v('fail', 'unrecognised reference');
        ELSIF EXISTS (SELECT 1 FROM public.sms_unit_transactions s WHERE s.ref = v_code) THEN
          v_c := public.fraud_guard_v('fail', 'units were issued', jsonb_build_object('amount', r.amount));
        END IF;
      END IF;

    ELSIF r.source = 'admin_operation' THEN
      v_rule := 'C3';
      -- admin_wallet_adjust (0171) writes the ledger row and its wallet_credit audit row in one transaction
      -- the audit row must name this very ledger reference (new_value.reference_id), not just any wallet credit for the user
      IF NOT EXISTS (SELECT 1 FROM public.admin_audit_log a
                      WHERE a.target_user_id = r.user_id AND a.action = 'wallet_credit'
                        AND a.new_value ->> 'reference_id' = r.reference_id
                        AND a.created_at BETWEEN r.ts - interval '5 minutes' AND r.ts + interval '5 minutes') THEN
        v_c := public.fraud_guard_v('fail', 'no admin audit record', jsonb_build_object('amount', r.amount));
      END IF;

    ELSIF r.source = 'leaderboard_prize' THEN
      v_rule := 'C4';
      v_uid := substring(r.reference_id from '^LB-(' || v_re || ')$');
      IF v_uid IS NULL THEN
        v_c := public.fraud_guard_v('fail', 'unrecognised reference');
      ELSIF NOT EXISTS (SELECT 1 FROM public.leaderboard_deliveries d WHERE d.result_id = v_uid::uuid AND d.user_id = r.user_id) THEN
        v_c := public.fraud_guard_v('fail', 'no prize delivery', jsonb_build_object('amount', r.amount));
      END IF;

    ELSIF r.source = 'momo_claim' THEN
      v_rule := 'C5';
      v_code := substring(r.reference_id from '^MOMO-(.+)$');
      IF v_code IS NULL THEN
        v_c := public.fraud_guard_v('fail', 'unrecognised reference');
      ELSE
        SELECT m.net_amount, m.amount INTO x
          FROM public.momo_transactions m
         WHERE m.transaction_id = v_code AND m.status = 'claimed' AND m.claimed_by = r.user_id;
        IF NOT FOUND THEN
          v_c := public.fraud_guard_v('fail', 'no claimed MoMo payment', jsonb_build_object('amount', r.amount));
        ELSIF r.amount > coalesce(x.net_amount, x.amount) + 0.01 THEN
          v_c := public.fraud_guard_v('fail', 'credited more than claimed',
                   jsonb_build_object('amount', r.amount, 'claimed', coalesce(x.net_amount, x.amount)));
        END IF;
      END IF;

    ELSIF r.source = 'debt_recovery' THEN
      v_rule := 'C6';
      v_uid := substring(r.reference_id from '^RECOVERY_FOR_ORDER_(' || v_re || ')$');
      IF v_uid IS NULL THEN
        v_c := public.fraud_guard_v('fail', 'unrecognised reference');
      ELSIF (SELECT count(*) FROM public.transactions t2
              WHERE t2.user_id = r.user_id AND t2.source = 'debt_recovery' AND t2.reference_id = r.reference_id) > 1 THEN
        v_c := public.fraud_guard_v('fail', 'recovered twice');
      ELSE
        -- lib/shop-service.ts createProfitRecord credits the owner of the shop it was given (the order's own shop, or its parent shop for a
        -- sub-agent sale), at most the profit of that sale
        SELECT o.shop_id, o.parent_shop_id, o.profit_amount, o.parent_profit_amount INTO x FROM public.shop_orders o WHERE o.id = v_uid::uuid;
        IF NOT FOUND THEN
          v_c := public.fraud_guard_v('fail', 'no shop order', jsonb_build_object('amount', r.amount));
        ELSIF NOT EXISTS (SELECT 1 FROM public.user_shops s WHERE s.id = x.shop_id AND s.user_id = r.user_id)
          AND NOT EXISTS (SELECT 1 FROM public.user_shops s WHERE s.id = x.parent_shop_id AND s.user_id = r.user_id) THEN
          v_c := public.fraud_guard_v('fail', 'recovery paid to a non-owner', jsonb_build_object('amount', r.amount));
        ELSIF r.amount > greatest(coalesce(x.profit_amount, 0), coalesce(x.parent_profit_amount, 0)) + 0.01 THEN
          v_c := public.fraud_guard_v('fail', 'recovery exceeds profit',
                   jsonb_build_object('amount', r.amount, 'profit', greatest(coalesce(x.profit_amount, 0), coalesce(x.parent_profit_amount, 0))));
        END IF;
      END IF;

    ELSE
      v_rule := 'C7';
      v_c := public.fraud_guard_v('fail', 'unknown credit source', jsonb_build_object('source', r.source));
    END IF;

    -- H3: this refund paid the buyer back, and the order it refunded is still completed (delivered)
    IF v_o_table IS NOT NULL THEN
      v_o_status := public.fraud_guard_order_status(v_o_table, v_o_id);
      IF v_o_status = 'completed' THEN
        v_h3 := public.fraud_guard_v('fail', 'refunded but delivered', jsonb_build_object('amount', r.amount));
      END IF;
    END IF;

    -- every record first, then every clear, then one close per subject
    IF v_c IS NOT NULL THEN
      PERFORM public.fraud_guard_record(v_rule, 'transactions', v_id, r.user_id, v_c ->> 'verdict', v_c ->> 'reason', v_c -> 'detail');
      IF v_c ->> 'verdict' = 'fail' THEN v_f := v_f + 1; ELSIF v_c ->> 'verdict' = 'exempt' THEN v_e := v_e + 1; END IF;
    END IF;
    IF v_h3 IS NOT NULL THEN
      PERFORM public.fraud_guard_record('H3', v_o_table, v_o_id::text, r.user_id, v_h3 ->> 'verdict', v_h3 ->> 'reason', v_h3 -> 'detail');
      v_f := v_f + 1;
    END IF;
    IF v_c IS NULL AND v_rule IS NOT NULL THEN
      PERFORM public.fraud_guard_clear(v_rule, 'transactions', v_id, false);
    END IF;
    IF v_h3 IS NULL AND v_o_table IS NOT NULL THEN
      PERFORM public.fraud_guard_clear('H3', v_o_table, v_o_id::text, false);
    END IF;
    PERFORM public.fraud_guard_close_case('transactions', v_id);
    IF v_o_table IS NOT NULL THEN
      PERFORM public.fraud_guard_close_case(v_o_table, v_o_id::text);
    END IF;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', v_e, 'next_ts', v_ts, 'next_id', v_id, 'done', v_n < v_limit);
END
$fn$;

-- ============ role changes (R1) ============
CREATE OR REPLACE FUNCTION public.fraud_guard_eval_roles(p_limit int DEFAULT 300) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $fn$
DECLARE
  r record;
  v_limit int := greatest(1, least(coalesce(p_limit, 300), 1000));
  v_n int := 0; v_f int := 0;
  v_ok boolean;
  v_created timestamptz;
BEGIN
  -- SKIP LOCKED: a concurrent run takes other rows, never the same one twice
  FOR r IN
    SELECT c.id, c.user_id, c.old_role, c.new_role, c.op, c.db_user, c.changed_at
      FROM public.fraud_guard_role_changes c
     WHERE c.evaluated_at IS NULL AND c.changed_at < now() - interval '10 minutes'
     ORDER BY c.changed_at, c.id
     LIMIT v_limit
       FOR UPDATE SKIP LOCKED
  LOOP
    v_n := v_n + 1;

    -- signup, and a sub-agent whose shop was deleted, need no further source
    v_ok := (r.op = 'insert' AND r.new_role IN ('user', 'sub_agent'))
         OR (r.old_role = 'sub_agent' AND r.new_role = 'user');

    -- signup under the configured default role (app_settings.signup_default_role, 'user' or 'dealer'): the role is set at the user's creation,
    -- either by the insert itself or by an update right after it
    IF NOT v_ok AND r.new_role IS NOT NULL THEN
      SELECT u.created_at INTO v_created FROM public.users u WHERE u.id = r.user_id;
      v_ok := v_created IS NOT NULL
          AND r.changed_at BETWEEN v_created - interval '10 minutes' AND v_created + interval '10 minutes'
          AND r.new_role = (SELECT s.signup_default_role FROM public.app_settings s LIMIT 1);
    END IF;

    -- an admin role action on this user whose recorded target role is the new role: changeUserRole 'user_role_change' (new_value.role),
    -- set-admin 'grant_admin' and remove-admin 'revoke_admin'. Other admin actions (wallet, suspend ...) do not explain a role change.
    IF NOT v_ok THEN
      v_ok := EXISTS (SELECT 1 FROM public.admin_audit_log a
                       WHERE a.target_user_id = r.user_id
                         AND a.action IN ('user_role_change', 'grant_admin', 'revoke_admin')
                         AND a.new_value ->> 'role' = r.new_role
                         AND a.created_at BETWEEN r.changed_at - interval '10 minutes' AND r.changed_at + interval '10 minutes');
    END IF;

    -- a subscription row created or touched around the change; only dealer changes are explained by one: a promotion to dealer needs an
    -- ACTIVE subscription (dealer upgrade, leaderboard dealer days), a dealer -> user demotion may follow any touch (expiry). One probe per column.
    IF NOT v_ok AND (r.new_role = 'dealer' OR (r.old_role = 'dealer' AND r.new_role = 'user')) THEN
      v_ok := EXISTS (SELECT 1 FROM public.user_subscriptions s
                       WHERE s.user_id = r.user_id AND (r.new_role <> 'dealer' OR s.status = 'active')
                         AND s.created_at BETWEEN r.changed_at - interval '10 minutes' AND r.changed_at + interval '10 minutes');
    END IF;
    IF NOT v_ok AND (r.new_role = 'dealer' OR (r.old_role = 'dealer' AND r.new_role = 'user')) THEN
      v_ok := EXISTS (SELECT 1 FROM public.user_subscriptions s
                       WHERE s.user_id = r.user_id AND (r.new_role <> 'dealer' OR s.status = 'active')
                         AND s.updated_at BETWEEN r.changed_at - interval '10 minutes' AND r.changed_at + interval '10 minutes');
    END IF;

    -- dealer expiry: demoted to user while no subscription is active any more
    IF NOT v_ok AND r.old_role = 'dealer' AND r.new_role = 'user' THEN
      v_ok := NOT EXISTS (SELECT 1 FROM public.user_subscriptions s
                           WHERE s.user_id = r.user_id AND s.status = 'active' AND s.end_date > r.changed_at);
    END IF;

    -- sub-agent join: the user's own shop under a parent shop was created around the change
    IF NOT v_ok AND r.new_role = 'sub_agent' THEN
      v_ok := EXISTS (SELECT 1 FROM public.user_shops sh
                       WHERE sh.user_id = r.user_id AND sh.parent_shop_id IS NOT NULL
                         AND sh.created_at BETWEEN r.changed_at - interval '10 minutes' AND r.changed_at + interval '10 minutes');
    END IF;

    IF NOT v_ok THEN
      PERFORM public.fraud_guard_record('R1', 'fraud_guard_role_changes', r.id::text, r.user_id, 'fail', 'role change without a source',
        jsonb_build_object('old_role', r.old_role, 'new_role', r.new_role, 'op', r.op, 'db_user', r.db_user));
      v_f := v_f + 1;
    END IF;

    UPDATE public.fraud_guard_role_changes SET evaluated_at = now() WHERE id = r.id;
  END LOOP;
  RETURN jsonb_build_object('evaluated', v_n, 'fails', v_f, 'exempt', 0, 'done', v_n < v_limit);
END
$fn$;

REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_credits(timestamptz, text, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_credits(timestamptz, text, int) TO service_role;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_roles(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_roles(int) TO service_role;

COMMIT;
