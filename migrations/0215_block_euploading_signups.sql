-- 0215: Block sign-ups from euploading.com.
-- (First committed as 0213, then 0214; renumbered because 0213_kuntanii_report_requests and
-- 0214_fraud_guard_bill_and_wa_shop_links landed on main at the same time.
-- APPLIED TO PROD 2026-12-04.)
--
-- Security audit 2026-12-02: accounts on this throwaway domain ran a probing
-- campaign (forged admin role claims since 2026-11-19, 44 API keys, sandbox-only
-- purchases). The disposable-email trigger on auth.users did not list the domain.
-- This redefines the function with the same body plus 'euploading' in the pattern.
-- The existing accounts are suspended separately (one-off data change, 2026-12-04).

CREATE OR REPLACE FUNCTION public.reject_disposable_email()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE dom text := lower(split_part(coalesce(NEW.email, ''), '@', 2));
BEGIN
  IF dom <> '' AND (
    dom ~ '(mailinator|tempmail|temp-mail|yopmail|guerrilla|sharklasers|trashmail|10minutemail|getnada|dispostable|maildrop|moakt|fakeinbox|throwaway|emailondeck|mintemail|discard|spam4|trbvm|tempr|wearehackerone|fldubai|bncinema|euploading)'
    OR dom IN ('test.com', 'example.com', 'example.org', 'example.net')
  ) THEN
    RAISE EXCEPTION 'disposable_email_blocked: temporary/disposable or test email providers are not allowed';
  END IF;
  RETURN NEW;
END;
$$;
