-- 0213_kuntanii_report_requests.sql
-- Kuntanii "not received" reports: a storefront buyer asks for a report on one order; the shop owner/admin later files it
-- (-> report_id) or dismisses it. One request per order. New table only, no backfill.
-- Service role only (RLS on, no policies, client roles revoked).
--
-- PRE-CHECK:  select to_regclass('public.kuntanii_report_requests');  -- must be NULL before the first apply
-- VERIFY:     select column_name, data_type from information_schema.columns
--               where table_schema='public' and table_name='kuntanii_report_requests' order by ordinal_position;

BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

CREATE TABLE IF NOT EXISTS public.kuntanii_report_requests (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_order_id  uuid        NOT NULL REFERENCES public.shop_orders(id) ON DELETE CASCADE,
  tracking_id    uuid        NOT NULL,
  phone_last4    text        NOT NULL,
  status         text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'filed', 'dismissed')),
  dismiss_reason text        NULL,
  report_id      uuid        NULL,
  decided_by     uuid        NULL,
  decided_at     timestamptz NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (shop_order_id)
);

CREATE INDEX IF NOT EXISTS kuntanii_report_requests_status_created_idx
  ON public.kuntanii_report_requests (status, created_at);

ALTER TABLE public.kuntanii_report_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.kuntanii_report_requests FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.kuntanii_report_requests TO service_role;

COMMIT;
