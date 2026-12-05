-- 0212_fraud_guard_indexes.sql
-- Fraud Guard R1: supporting indexes, found missing on prod on 2026-12-04 (pg_indexes listing before release).
-- NO transaction wrapper: CREATE INDEX CONCURRENTLY cannot run inside one. Send EACH statement on its own request.
-- Every statement is additive and IF NOT EXISTS, so a re-run is a no-op. A failed CONCURRENTLY build leaves an INVALID index:
--   select indexrelid::regclass from pg_index where not indisvalid;  -> DROP INDEX CONCURRENTLY <it>; then re-run the statement.
-- Timing before these indexes (one 300-row page each, rolled back): every evaluator under 2 s; shop_orders slowest at ~1.8 s.

-- Required by the dealer-upgrade 23505 path (charge-events Task 11). Prod had 0 duplicate payment_reference values on 2026-12-04.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS user_subscriptions_payment_reference_uniq ON public.user_subscriptions (payment_reference) WHERE payment_reference IS NOT NULL;

-- Evaluator probes with no supporting index on prod (unscoped transactions.reference_id, payment_attempts.order_id,
-- the 0211 Special-group sibling lookup on hubtel_transactions.hubtel_order_id).
CREATE INDEX CONCURRENTLY IF NOT EXISTS transactions_reference_id_idx ON public.transactions (reference_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS payment_attempts_order_id_idx ON public.payment_attempts (order_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS hubtel_transactions_hubtel_order_id_idx ON public.hubtel_transactions (hubtel_order_id);

-- Evaluator keyset scans on the largest sources: (lb_ts(created_at), id::text). The existing lb_* indexes are partial (completed only).
CREATE INDEX CONCURRENTLY IF NOT EXISTS fg_shop_orders_keyset_idx ON public.shop_orders (public.lb_ts(created_at), (id::text));
CREATE INDEX CONCURRENTLY IF NOT EXISTS fg_orders_keyset_idx ON public.orders (public.lb_ts(created_at), (id::text));
CREATE INDEX CONCURRENTLY IF NOT EXISTS fg_transactions_keyset_idx ON public.transactions (public.lb_ts(created_at), (id::text));
CREATE INDEX CONCURRENTLY IF NOT EXISTS fg_ussd_shop_orders_keyset_idx ON public.ussd_shop_orders (public.lb_ts(created_at), (id::text));
