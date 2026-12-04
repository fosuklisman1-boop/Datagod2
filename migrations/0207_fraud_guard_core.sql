-- 0207_fraud_guard_core.sql
-- Fraud Guard R1 (watch-only): core tables, the role-change log trigger and the fraud_guard_record upsert helper.
-- New tables + nullable columns only, no backfill. Service role only (RLS on, no policies, client roles revoked).
-- The users trigger is AFTER and fail-open: it can never block or alter a write to public.users.
--
-- PRE-CHECK:  select to_regclass('public.fraud_guard_events');  -- NULL before the first apply
-- VERIFY:     select tgname from pg_trigger where tgname = 'fraud_guard_role_log_trg';

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

CREATE TABLE IF NOT EXISTS public.fraud_guard_settings (
  id             boolean     PRIMARY KEY DEFAULT true CHECK (id),
  -- Off until the controller turns it on after the prod EXPLAIN check of the evaluators.
  scan_enabled   boolean     NOT NULL DEFAULT false,
  digest_enabled boolean     NOT NULL DEFAULT true,
  rules          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  updated_at     timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.fraud_guard_settings (id, scan_enabled) VALUES (true, false) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.fraud_guard_events (
  id            bigserial   PRIMARY KEY,
  rule          text        NOT NULL CHECK (rule ~ '^(H[1-5]|C[1-7]|R1)$'),
  subject_table text        NOT NULL,
  subject_id    text        NOT NULL,
  user_id       uuid        NULL,
  verdict       text        NOT NULL CHECK (verdict IN ('fail', 'exempt', 'unknown')),
  reason        text        NOT NULL,
  detail        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  mode          text        NOT NULL DEFAULT 'shadow',
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rule, subject_table, subject_id)
);
-- fraud_guard_close_case looks for any failing event of a subject: this partial index matches its `verdict = 'fail'` predicate.
CREATE INDEX IF NOT EXISTS fraud_guard_events_subject_fail_idx
  ON public.fraud_guard_events (subject_table, subject_id) WHERE verdict = 'fail';
CREATE INDEX IF NOT EXISTS fraud_guard_events_last_seen_idx ON public.fraud_guard_events (last_seen_at);

-- Per-source scan cursor: each hourly sweep resumes where the last one stopped (NULL = start the window again).
CREATE TABLE IF NOT EXISTS public.fraud_guard_cursors (
  source     text        PRIMARY KEY,
  after_ts   timestamptz NULL,
  after_id   text        NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.fraud_guard_runs (
  id          bigserial   PRIMARY KEY,
  source      text        NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz NULL,
  evaluated   int         NOT NULL DEFAULT 0,
  fails       int         NOT NULL DEFAULT 0,
  exempt      int         NOT NULL DEFAULT 0,
  error       text        NULL
);

CREATE TABLE IF NOT EXISTS public.fraud_cases (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_type text        NOT NULL,
  subject_id   text        NOT NULL,
  user_id      uuid        NULL,
  colour       text        NOT NULL CHECK (colour IN ('green', 'amber', 'red')),
  status       text        NOT NULL DEFAULT 'shadow' CHECK (status IN ('shadow', 'open', 'cleared', 'paused', 'banned')),
  signals      jsonb       NOT NULL DEFAULT '[]'::jsonb,
  decision     text        NULL,
  decided_by   uuid        NULL,
  decided_at   timestamptz NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subject_type, subject_id)
);

CREATE TABLE IF NOT EXISTS public.fraud_guard_role_changes (
  id           bigserial   PRIMARY KEY,
  user_id      uuid        NOT NULL,
  old_role     text        NULL,
  new_role     text        NULL,
  op           text        NOT NULL CHECK (op IN ('insert', 'update')),
  db_user      text        NOT NULL DEFAULT current_user,
  changed_at   timestamptz NOT NULL DEFAULT now(),
  evaluated_at timestamptz NULL
);
CREATE INDEX IF NOT EXISTS fraud_guard_role_changes_unevaluated_idx
  ON public.fraud_guard_role_changes (changed_at) WHERE evaluated_at IS NULL;

CREATE TABLE IF NOT EXISTS public.payment_disputes (
  id          bigserial   PRIMARY KEY,
  gateway     text        NOT NULL DEFAULT 'paystack',
  dispute_id  text        NOT NULL,
  reference   text        NULL,
  status      text        NULL,
  amount      numeric     NULL,
  event       text        NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (gateway, dispute_id, event)
);

-- Card metadata and batch reference (nullable, no backfill).
ALTER TABLE public.wallet_payments
  ADD COLUMN IF NOT EXISTS pay_channel text,
  ADD COLUMN IF NOT EXISTS card_type text,
  ADD COLUMN IF NOT EXISTS card_bin text,
  ADD COLUMN IF NOT EXISTS card_country text,
  ADD COLUMN IF NOT EXISTS card_bank text,
  ADD COLUMN IF NOT EXISTS card_signature text;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS batch_reference text;

-- Lock every new table to the service role.
ALTER TABLE public.fraud_guard_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fraud_guard_settings FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.fraud_guard_settings TO service_role;

ALTER TABLE public.fraud_guard_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fraud_guard_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.fraud_guard_events TO service_role;

ALTER TABLE public.fraud_guard_cursors ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fraud_guard_cursors FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.fraud_guard_cursors TO service_role;

ALTER TABLE public.fraud_guard_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fraud_guard_runs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.fraud_guard_runs TO service_role;

ALTER TABLE public.fraud_cases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fraud_cases FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.fraud_cases TO service_role;

ALTER TABLE public.fraud_guard_role_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fraud_guard_role_changes FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.fraud_guard_role_changes TO service_role;

ALTER TABLE public.payment_disputes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payment_disputes FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.payment_disputes TO service_role;

REVOKE ALL ON SEQUENCE public.fraud_guard_events_id_seq, public.fraud_guard_runs_id_seq,
  public.fraud_guard_role_changes_id_seq, public.payment_disputes_id_seq FROM PUBLIC, anon, authenticated;
GRANT ALL ON SEQUENCE public.fraud_guard_events_id_seq, public.fraud_guard_runs_id_seq,
  public.fraud_guard_role_changes_id_seq, public.payment_disputes_id_seq TO service_role;

-- Role-change log: AFTER trigger, never touches NEW, swallows every error so a users write can never fail because of it.
CREATE OR REPLACE FUNCTION public.fraud_guard_role_log()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
BEGIN
  BEGIN
    IF TG_OP = 'INSERT' OR OLD.role IS DISTINCT FROM NEW.role THEN
      INSERT INTO public.fraud_guard_role_changes (user_id, old_role, new_role, op, db_user)
      VALUES (NEW.id,
              CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.role END,
              NEW.role,
              CASE WHEN TG_OP = 'INSERT' THEN 'insert' ELSE 'update' END,
              coalesce(nullif(current_setting('role', true), 'none'), session_user)::text);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
  END;
  RETURN NULL;
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_role_log() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_role_log() TO service_role;

DROP TRIGGER IF EXISTS fraud_guard_role_log_trg ON public.users;
CREATE TRIGGER fraud_guard_role_log_trg
  AFTER INSERT OR UPDATE OF role ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.fraud_guard_role_log();

-- Upsert helper used by every rule function.
CREATE OR REPLACE FUNCTION public.fraud_guard_record(
  p_rule text, p_table text, p_id text, p_user uuid, p_verdict text, p_reason text, p_detail jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $fn$
BEGIN
  INSERT INTO public.fraud_guard_events (rule, subject_table, subject_id, user_id, verdict, reason, detail)
  VALUES (p_rule, p_table, p_id, p_user, p_verdict, p_reason, COALESCE(p_detail, '{}'::jsonb))
  ON CONFLICT (rule, subject_table, subject_id) DO UPDATE
    SET verdict = EXCLUDED.verdict, reason = EXCLUDED.reason, detail = EXCLUDED.detail, last_seen_at = now();

  IF p_verdict = 'fail' THEN
    INSERT INTO public.fraud_cases (subject_type, subject_id, user_id, colour, status, signals)
    VALUES (p_table, p_id, p_user, 'red', 'shadow', jsonb_build_array(jsonb_build_object('rule', p_rule, 'reason', p_reason)))
    ON CONFLICT (subject_type, subject_id) DO UPDATE
      SET signals = CASE
            WHEN public.fraud_cases.signals @> jsonb_build_array(jsonb_build_object('rule', p_rule, 'reason', p_reason))
              THEN public.fraud_cases.signals
            ELSE public.fraud_cases.signals || jsonb_build_array(jsonb_build_object('rule', p_rule, 'reason', p_reason))
          END,
          -- a case auto-cleared by the rule evaluators reopens when a rule fails on it again
          status     = CASE WHEN public.fraud_cases.status = 'cleared' THEN 'shadow' ELSE public.fraud_cases.status END,
          decision   = CASE WHEN public.fraud_cases.status = 'cleared' THEN NULL ELSE public.fraud_cases.decision END,
          decided_by = CASE WHEN public.fraud_cases.status = 'cleared' THEN NULL ELSE public.fraud_cases.decided_by END,
          decided_at = CASE WHEN public.fraud_cases.status = 'cleared' THEN NULL ELSE public.fraud_cases.decided_at END,
          updated_at = now();
  END IF;
END
$fn$;
REVOKE EXECUTE ON FUNCTION public.fraud_guard_record(text, text, text, uuid, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fraud_guard_record(text, text, text, uuid, text, text, jsonb) TO service_role;

COMMIT;
