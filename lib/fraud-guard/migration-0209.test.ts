// migrations/0209_fraud_guard_rules_products.sql and its self-test, run in PGlite (WASM Postgres). Nothing here touches a real database.
import { describe, it, expect } from "vitest"
import { readFileSync } from "fs"
import { join } from "path"
import { buildRunString, code } from "../ai-console/migration-0189-run"

const read = (f: string) => readFileSync(join(process.cwd(), "migrations", f), "utf8").replace(/\r\n/g, "\n")
const FILE = "0209_fraud_guard_rules_products.sql"
const SELFTEST_FILE = "0209_fraud_guard_rules_products.selftest.sql"
const migration = () => read(FILE)
const SOURCES = ["airtime_orders", "hubtel_bill_orders", "results_checker_orders", "afa_orders", "ussd_afa_orders", "ussd_shop_token_purchases", "user_subscriptions"]

describe("0209 migration text", () => {
  it("is one transaction with timeouts and exactly one COMMIT", () => {
    const c = code(migration())
    expect(c).toMatch(/^BEGIN;\s*$/m)
    expect(c).toMatch(/SET LOCAL lock_timeout = '\d+s';/)
    expect(c).toMatch(/SET LOCAL statement_timeout = '\d+s';/)
    expect(c.match(/\bCOMMIT\b/g)).toHaveLength(1)
  })

  it("the run string has no COMMIT and ends by raising SELFTEST_OK", () => {
    const run = buildRunString(migration(), read(SELFTEST_FILE))
    expect(code(run)).not.toMatch(/\bCOMMIT\b/i)
    expect(code(run).trimEnd()).toMatch(/RAISE EXCEPTION 'SELFTEST_OK 0209';\s*END\s*\$selftest\$;$/)
  })

  it("is SECURITY DEFINER with a pinned search_path and service-role-only grants for every evaluator", () => {
    const c = code(migration())
    for (const s of SOURCES) {
      expect(c).toMatch(new RegExp(`REVOKE EXECUTE ON FUNCTION public\\.fraud_guard_eval_${s}\\(timestamptz, text, int\\) FROM PUBLIC, anon, authenticated`))
      expect(c).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.fraud_guard_eval_${s}\\(timestamptz, text, int\\) TO service_role`))
    }
    expect((c.match(/SECURITY DEFINER SET search_path = public/g) ?? []).length).toBe(SOURCES.length)
  })

  it("reuses the 0208 helpers instead of redefining them", () => {
    const c = code(migration())
    for (const fn of ["fraud_guard_record", "fraud_guard_settle", "fraud_guard_clear", "fraud_guard_close_case", "fraud_guard_v"]) {
      expect(c).not.toMatch(new RegExp(`CREATE (OR REPLACE )?FUNCTION public\\.${fn}\\b`))
    }
  })
})

async function loadPGlite(): Promise<any> {
  try {
    const name = "@electric-sql/pglite"
    return (await import(/* @vite-ignore */ name)).PGlite
  } catch {
    return null
  }
}
const PGliteCtor = await loadPGlite()

const ROLES = `
  CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
`
// Columns mirror the real tables (migrations + the code that writes the rows); only what 0208/0209 touch.
const STUBS = `
  CREATE TABLE public.users(id uuid PRIMARY KEY, role text, is_suspended boolean DEFAULT false, pricing_mode text NOT NULL DEFAULT 'role');
  CREATE TABLE public.packages(id uuid PRIMARY KEY, price numeric, dealer_price numeric);
  CREATE TABLE public.role_package_prices(role_id uuid, package_id uuid, price numeric);
  CREATE TABLE public.user_package_prices(user_id uuid, package_id uuid, price numeric);
  CREATE TABLE public.transactions(user_id uuid, type text, source text, reference_id text, amount numeric, created_at timestamptz DEFAULT now());
  CREATE TABLE public.wallet_payments(id uuid DEFAULT gen_random_uuid(), user_id uuid, reference text, order_id uuid, order_type text, status text, amount numeric, fee numeric);
  CREATE TABLE public.payment_attempts(id uuid DEFAULT gen_random_uuid(), reference text, order_id uuid, status text, payment_type text);
  CREATE TABLE public.hubtel_transactions(order_table text, order_id uuid, paid_at timestamptz, amount_paid numeric);
  CREATE TABLE public.hubtel_wallet_payments(order_table text, order_id uuid, user_id uuid, state text DEFAULT 'debited');
  CREATE TABLE public.hubtel_payments(reference text PRIMARY KEY, internal_reference text, status text);
  CREATE TABLE public.user_shops(id uuid PRIMARY KEY, user_id uuid);
  CREATE TABLE public.leaderboard_deliveries(user_id uuid, prize_type text, order_table text, order_id text);
  CREATE TABLE public.orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid()); -- only so 0207 can add orders.batch_reference
  CREATE TABLE public.subscription_plans(id uuid PRIMARY KEY, price numeric(10,2) NOT NULL);
  CREATE TABLE public.airtime_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, total_paid numeric, status text, payment_status text, transaction_id text, created_at timestamptz);
  CREATE TABLE public.hubtel_bill_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, reference_code text, payment_reference text,
    amount numeric, paid_amount numeric, cashback_amount numeric, status text, payment_status text, created_at timestamptz);
  CREATE TABLE public.results_checker_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, total_paid numeric, status text, payment_status text, channel text, created_at timestamptz);
  CREATE TABLE public.afa_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, transaction_code text, amount numeric, status text, created_at timestamptz);
  CREATE TABLE public.ussd_afa_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), shop_id uuid, amount numeric, paystack_reference text, order_status text, payment_status text, created_at timestamptz);
  CREATE TABLE public.ussd_shop_token_purchases(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), shop_code_id uuid, shop_id uuid, amount_paid numeric,
    payment_method text, paystack_reference text, payment_status text, created_at timestamptz);
  CREATE TABLE public.user_subscriptions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, plan_id uuid, amount_paid numeric, payment_reference text, status text, created_at timestamptz);
  CREATE FUNCTION public.lb_ts(ts timestamp) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$ SELECT ts AT TIME ZONE 'UTC' $$;
  CREATE FUNCTION public.lb_ts(ts timestamptz) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$ SELECT ts $$;
  CREATE FUNCTION public.role_price_for(p_role text, p_package uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN p_role = 'dealer' THEN p.dealer_price ELSE p.price END FROM public.packages p WHERE p.id = p_package $$;`

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const U = id(1) // plain buyer
const PLAN = id(500) // dealer plan, price 50
const SHOP = id(900)
const iso = (minsAgo: number) => new Date(Date.now() - minsAgo * 60_000).toISOString()

async function fresh(): Promise<any> {
  const db = new PGliteCtor()
  await db.exec(ROLES)
  await db.exec(STUBS)
  await db.exec(read("0207_fraud_guard_core.sql"))
  await db.exec(read("0208_fraud_guard_rules_data.sql"))
  await db.exec(migration())
  await db.exec(`
    INSERT INTO public.users(id, role) VALUES ('${U}', 'user');
    INSERT INTO public.subscription_plans(id, price) VALUES ('${PLAN}', 50.00);`)
  return db
}
const events = async (db: any) =>
  (await db.query("select rule, subject_table, subject_id, verdict, reason, detail from public.fraud_guard_events order by id")).rows
const ev = async (db: any, src: string, after: [string | null, string | null] = [null, null], limit = 300) =>
  (await db.query(`select public.fraud_guard_eval_${src}($1::timestamptz, $2::text, $3::int) as r`, [after[0], after[1], limit])).rows[0].r
const caseStatus = async (db: any, sid: string) =>
  (await db.query("select status from public.fraud_cases where subject_id = $1", [sid])).rows[0]?.status

describe.skipIf(!PGliteCtor)("0209 in PGlite", () => {
  it("the self-rolling-back run string reports SELFTEST_OK and leaves no function behind", async () => {
    const db = new PGliteCtor()
    await db.exec(ROLES)
    await db.exec(STUBS)
    await db.exec(read("0207_fraud_guard_core.sql"))
    await db.exec(read("0208_fraud_guard_rules_data.sql"))
    await expect(db.exec(buildRunString(migration(), read(SELFTEST_FILE)))).rejects.toThrow(/^SELFTEST_OK 0209/)
    await db.exec("ROLLBACK")
    const r = await db.query("select to_regprocedure('public.fraud_guard_eval_airtime_orders(timestamptz,text,int)') as f")
    expect(r.rows[0].f).toBeNull()
  }, 60_000)

  it("applies twice (CREATE OR REPLACE) and returns the documented JSON shape on empty tables", async () => {
    const db = await fresh()
    await db.exec(migration())
    for (const s of SOURCES) {
      expect(await ev(db, s)).toMatchObject({ evaluated: 0, fails: 0, exempt: 0, next_ts: null, next_id: null, done: true })
    }
  }, 60_000)

  it("airtime: a wallet order with its airtime_purchase debit is clean; one without is an H1 fail", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.airtime_orders(id, user_id, total_paid, status, created_at) VALUES
        ('${id(11)}', '${U}', 10.0, 'completed', '${iso(60)}'), ('${id(12)}', '${U}', 10.0, 'completed', '${iso(59)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'airtime_purchase', '${id(11)}', 10.0);`)
    expect(await ev(db, "airtime_orders")).toMatchObject({ evaluated: 2, fails: 1, exempt: 0, done: true })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H1", subject_table: "airtime_orders", subject_id: id(12), verdict: "fail", reason: "no payment found" })
  }, 60_000)

  it("airtime: a price-0 prize is exempt 'prize'; a price-0 unlinked order is an H5 fail", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.airtime_orders(id, user_id, total_paid, status, created_at) VALUES
        ('${id(21)}', '${U}', 0, 'completed', '${iso(60)}'), ('${id(22)}', '${U}', 0, 'completed', '${iso(59)}');
      INSERT INTO public.leaderboard_deliveries(user_id, prize_type, order_table, order_id) VALUES ('${U}', 'airtime', 'airtime_orders', '${id(21)}');`)
    expect(await ev(db, "airtime_orders")).toMatchObject({ evaluated: 2, fails: 1, exempt: 1 })
    const e = await events(db)
    expect(e.find((x: any) => x.subject_id === id(21))).toMatchObject({ verdict: "exempt", reason: "prize" })
    expect(e.find((x: any) => x.subject_id === id(22))).toMatchObject({ rule: "H5", verdict: "fail", reason: "zero price" })
  }, 60_000)

  it("airtime: storefront/USSD evidence paths (wallet_payments, hubtel_transactions, hubtel_wallet_payments) each count as payment", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.airtime_orders(id, user_id, total_paid, status, created_at) VALUES
        ('${id(31)}', NULL, 5.0, 'completed', '${iso(60)}'), ('${id(32)}', NULL, 5.0, 'completed', '${iso(59)}'),
        ('${id(33)}', NULL, 5.0, 'completed', '${iso(58)}'), ('${id(34)}', NULL, 5.0, 'completed', '${iso(57)}');
      INSERT INTO public.wallet_payments(reference, order_id, order_type, status, amount, fee) VALUES ('WP-1', '${id(31)}', 'airtime', 'completed', 5.0, 0);
      INSERT INTO public.hubtel_transactions(order_table, order_id, paid_at, amount_paid) VALUES ('airtime_orders', '${id(32)}', now(), 5.0);
      INSERT INTO public.hubtel_wallet_payments(order_table, order_id, user_id, state) VALUES ('airtime_orders', '${id(33)}', '${U}', 'debited');`)
    await ev(db, "airtime_orders")
    expect((await events(db)).map((x: any) => x.subject_id)).toEqual([id(34)])
  }, 60_000)

  it("airtime: statuses outside processing/completed are not evaluated for rules and clear stale verdicts", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.airtime_orders(id, user_id, total_paid, status, created_at) VALUES ('${id(41)}', '${U}', 10.0, 'completed', '${iso(60)}')`)
    await ev(db, "airtime_orders")
    expect(await events(db)).toHaveLength(1)
    await db.exec(`UPDATE public.airtime_orders SET status = 'refunded' WHERE id = '${id(41)}'`)
    await ev(db, "airtime_orders")
    expect(await events(db)).toHaveLength(0)
    expect(await caseStatus(db, id(41))).toBe("cleared")
  }, 60_000)

  it("a row created 1 minute ago is not evaluated", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.airtime_orders(id, user_id, total_paid, status, created_at) VALUES ('${id(42)}', '${U}', 10.0, 'completed', '${iso(1)}')`)
    expect((await ev(db, "airtime_orders")).evaluated).toBe(0)
  }, 60_000)

  it("H4: a suspended airtime buyer fails even when the order is paid", async () => {
    const db = await fresh()
    await db.exec(`
      UPDATE public.users SET is_suspended = true WHERE id = '${U}';
      INSERT INTO public.airtime_orders(id, user_id, total_paid, status, created_at) VALUES ('${id(43)}', '${U}', 10.0, 'completed', '${iso(60)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'airtime_purchase', '${id(43)}', 10.0);`)
    await ev(db, "airtime_orders")
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H4", verdict: "fail", reason: "suspended buyer" })
  }, 60_000)

  it("bills: a utility_bill debit whose reference is the reference_code is clean; none is an H1 fail", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.hubtel_bill_orders(id, user_id, reference_code, amount, status, payment_status, created_at) VALUES
        ('${id(51)}', '${U}', 'BILL-1', 20.0, 'completed', 'paid', '${iso(60)}'),
        ('${id(52)}', '${U}', 'BILL-2', 20.0, 'completed', 'paid', '${iso(59)}'),
        ('${id(53)}', '${U}', 'BILL-3', 20.0, 'failed', 'unpaid', '${iso(58)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'utility_bill', 'BILL-1', 20.0);`)
    expect(await ev(db, "hubtel_bill_orders")).toMatchObject({ evaluated: 3, fails: 1 })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H1", subject_id: id(52), verdict: "fail" })
  }, 60_000)

  it("bills: H2 floor is amount minus cashback (paid 19 of 20 with 1 cashback is fine, 18 fails); storefront rows pay via payment_reference", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.hubtel_bill_orders(id, user_id, reference_code, amount, paid_amount, cashback_amount, status, payment_status, created_at) VALUES
        ('${id(54)}', '${U}', 'BILL-A', 20.0, 19.0, 1.0, 'completed', 'paid', '${iso(60)}'),
        ('${id(55)}', '${U}', 'BILL-B', 20.0, 18.0, 1.0, 'completed', 'paid', '${iso(59)}');
      INSERT INTO public.hubtel_bill_orders(id, user_id, reference_code, payment_reference, amount, status, payment_status, created_at)
        VALUES ('${id(56)}', NULL, 'BILL-C', 'WP-BILL', 15.0, 'completed', 'paid', '${iso(58)}');
      INSERT INTO public.wallet_payments(reference, status, amount, fee) VALUES ('WP-BILL', 'completed', 15.0, 0);
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'utility_bill', 'BILL-A', 19.0), ('${U}', 'debit', 'utility_bill', 'BILL-B', 18.0);`)
    await ev(db, "hubtel_bill_orders")
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H2", subject_id: id(55), verdict: "fail", reason: "below admin price" })
    expect(Number(e[0].detail.floor)).toBe(19)
    expect(Number(e[0].detail.paid)).toBe(18)
  }, 60_000)

  it("results checker: wallet debit and gateway evidence are clean; unpaid is an H1 fail; zero is H5", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.results_checker_orders(id, user_id, total_paid, status, created_at) VALUES
        ('${id(61)}', '${U}', 12.0, 'completed', '${iso(60)}'), ('${id(62)}', NULL, 12.0, 'completed', '${iso(59)}'),
        ('${id(63)}', '${U}', 12.0, 'completed', '${iso(58)}'), ('${id(64)}', '${U}', 0, 'completed', '${iso(57)}'),
        ('${id(65)}', '${U}', 12.0, 'pending', '${iso(56)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'results_checker_purchase', '${id(61)}', 12.0);
      INSERT INTO public.wallet_payments(reference, order_id, order_type, status, amount, fee) VALUES ('WP-RC', '${id(62)}', 'results_checker', 'completed', 12.0, 0);`)
    expect(await ev(db, "results_checker_orders")).toMatchObject({ evaluated: 5, fails: 2 })
    const e = await events(db)
    expect(e.map((x: any) => `${x.rule}:${x.subject_id}`).sort()).toEqual([`H1:${id(63)}`, `H5:${id(64)}`].sort())
  }, 60_000)

  it("afa: a debit whose reference is the transaction_code is clean; a mismatch is an H1 fail", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.afa_orders(id, user_id, transaction_code, amount, status, created_at) VALUES
        ('${id(71)}', '${U}', 'AFA-TX-1', 30.0, 'completed', '${iso(60)}'), ('${id(72)}', '${U}', 'AFA-TX-2', 30.0, 'completed', '${iso(59)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES
        ('${U}', 'debit', 'afa_registration', 'AFA-TX-1', 30.0), ('${U}', 'debit', 'afa_registration', 'AFA-TX-OTHER', 30.0);`)
    expect(await ev(db, "afa_orders")).toMatchObject({ evaluated: 2, fails: 1 })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H1", subject_table: "afa_orders", subject_id: id(72), verdict: "fail" })
  }, 60_000)

  it("ussd_afa_orders: paid attempt / hubtel payment are clean; none is 'unknown' (no case); pending payment is ignored", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.ussd_afa_orders(id, amount, paystack_reference, order_status, payment_status, created_at) VALUES
        ('${id(81)}', 30.0, 'PSK-A', 'completed', 'completed', '${iso(60)}'), ('${id(82)}', 30.0, NULL, 'completed', 'completed', '${iso(59)}'),
        ('${id(83)}', 30.0, NULL, 'completed', 'completed', '${iso(58)}'), ('${id(84)}', 30.0, NULL, 'pending', 'pending', '${iso(57)}');
      INSERT INTO public.payment_attempts(reference, status) VALUES ('PSK-A', 'completed');
      INSERT INTO public.hubtel_transactions(order_table, order_id, paid_at, amount_paid) VALUES ('ussd_afa_orders', '${id(83)}', now(), 30.0);`)
    expect(await ev(db, "ussd_afa_orders")).toMatchObject({ evaluated: 4, fails: 0 })
    const e = await events(db)
    expect(e.map((x: any) => x.subject_id)).toEqual([id(82)])
    expect(e[0]).toMatchObject({ rule: "H1", verdict: "unknown", reason: "no durable gateway trace" })
    expect(await caseStatus(db, id(82))).toBeUndefined()
  }, 60_000)

  it("ussd_afa_orders: a completed order whose paystack_reference is set but has no other evidence is H1 unknown, no case (the reference is stamped before payment)", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.ussd_afa_orders(id, amount, paystack_reference, order_status, payment_status, created_at)
        VALUES ('${id(151)}', 30.0, '${id(151)}', 'completed', 'completed', '${iso(60)}');`)
    expect(await ev(db, "ussd_afa_orders")).toMatchObject({ evaluated: 1, fails: 0 })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H1", verdict: "unknown", reason: "no durable gateway trace" })
    expect(await caseStatus(db, id(151))).toBeUndefined()
  }, 60_000)

  it("ussd_afa_orders: a Hubtel-paid storefront order (hubtel_payments.internal_reference = id) leaves no event; one with no evidence is unknown", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.user_shops(id, user_id) VALUES ('${SHOP}', '${U}');
      INSERT INTO public.ussd_afa_orders(id, shop_id, amount, order_status, payment_status, created_at) VALUES
        ('${id(152)}', '${SHOP}', 30.0, 'completed', 'completed', '${iso(60)}'), ('${id(153)}', '${SHOP}', 30.0, 'completed', 'completed', '${iso(59)}');
      INSERT INTO public.hubtel_payments(reference, internal_reference, status) VALUES ('0123456789abcdef0123456789abcdef', '${id(152)}', 'paid');`)
    expect(await ev(db, "ussd_afa_orders")).toMatchObject({ evaluated: 2, fails: 0 })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H1", subject_id: id(153), verdict: "unknown" })
    expect((await db.query("select user_id from public.fraud_guard_events")).rows[0].user_id).toBe(U)
  }, 60_000)

  it("ussd_afa_orders: a suspended shop owner fails H4 on a paid storefront order", async () => {
    const db = await fresh()
    await db.exec(`
      UPDATE public.users SET is_suspended = true WHERE id = '${U}';
      INSERT INTO public.user_shops(id, user_id) VALUES ('${SHOP}', '${U}');
      INSERT INTO public.ussd_afa_orders(id, shop_id, amount, paystack_reference, order_status, payment_status, created_at)
        VALUES ('${id(154)}', '${SHOP}', 30.0, '${id(154)}', 'completed', 'completed', '${iso(60)}');
      INSERT INTO public.hubtel_payments(reference, internal_reference, status) VALUES ('fedcba9876543210fedcba9876543210', '${id(154)}', 'paid');`)
    await ev(db, "ussd_afa_orders")
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H4", verdict: "fail" })
  }, 60_000)

  it("airtime: a WhatsApp-shop MoMo order with transaction_id set and payment completed (no payment_attempts) leaves no event", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.airtime_orders(id, user_id, total_paid, status, payment_status, transaction_id, created_at) VALUES
        ('${id(161)}', NULL, 5.0, 'completed', 'completed', 'PSK-TX-1', '${iso(60)}'),
        ('${id(162)}', NULL, 5.0, 'completed', 'completed', NULL, '${iso(59)}');`)
    await ev(db, "airtime_orders")
    expect((await events(db)).map((x: any) => x.subject_id)).toEqual([id(162)])
  }, 60_000)

  it("results checker: a WhatsApp-shop order with no trace is 'unknown' (no durable gateway trace), not a fail, and opens no case", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.results_checker_orders(id, user_id, total_paid, status, payment_status, channel, created_at) VALUES
        ('${id(171)}', NULL, 12.0, 'completed', 'completed', 'whatsapp_shop', '${iso(60)}'),
        ('${id(172)}', NULL, 12.0, 'completed', 'completed', NULL, '${iso(59)}');`)
    expect(await ev(db, "results_checker_orders")).toMatchObject({ evaluated: 2, fails: 1 })
    const e = await events(db)
    expect(e.find((x: any) => x.subject_id === id(171))).toMatchObject({ rule: "H1", verdict: "unknown", reason: "no durable gateway trace" })
    expect(e.find((x: any) => x.subject_id === id(172))).toMatchObject({ rule: "H1", verdict: "fail", reason: "no payment found" })
    expect(await caseStatus(db, id(171))).toBeUndefined()
  }, 60_000)

  it("token purchase: a zero-amount completed wallet activation is exempt 'free', not a fail", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.ussd_shop_token_purchases(id, shop_code_id, shop_id, amount_paid, payment_method, payment_status, created_at)
        VALUES ('${id(181)}', '${id(930)}', '${SHOP}', 0, 'wallet', 'completed', '${iso(60)}');`)
    expect(await ev(db, "ussd_shop_token_purchases")).toMatchObject({ evaluated: 1, fails: 0, exempt: 1 })
    expect((await events(db))[0]).toMatchObject({ rule: "H1", verdict: "exempt", reason: "free" })
  }, 60_000)

  it("token purchase: a zero-amount completed momo purchase with no evidence is an H1 fail (the free exemption is wallet-only)", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.ussd_shop_token_purchases(id, shop_code_id, shop_id, amount_paid, payment_method, payment_status, created_at)
        VALUES ('${id(182)}', '${id(931)}', '${SHOP}', 0, 'momo', 'completed', '${iso(60)}');`)
    expect(await ev(db, "ussd_shop_token_purchases")).toMatchObject({ evaluated: 1, fails: 1, exempt: 0 })
    expect((await events(db))[0]).toMatchObject({ rule: "H1", verdict: "fail", reason: "no payment found" })
  }, 60_000)

  it("token purchase: manual is exempt 'admin grant', free is exempt 'free'", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.ussd_shop_token_purchases(id, shop_code_id, shop_id, amount_paid, payment_method, payment_status, created_at) VALUES
        ('${id(91)}', '${id(910)}', '${SHOP}', 0, 'manual', 'completed', '${iso(60)}'),
        ('${id(92)}', '${id(911)}', '${SHOP}', 0, 'free', 'completed', '${iso(59)}');`)
    expect(await ev(db, "ussd_shop_token_purchases")).toMatchObject({ evaluated: 2, fails: 0, exempt: 2 })
    const e = await events(db)
    expect(e.find((x: any) => x.subject_id === id(91))).toMatchObject({ rule: "H1", verdict: "exempt", reason: "admin grant" })
    expect(e.find((x: any) => x.subject_id === id(92))).toMatchObject({ rule: "H1", verdict: "exempt", reason: "free" })
  }, 60_000)

  it("token purchase: owner wallet debit (either activation source) and gateway payment are clean; none fails", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.user_shops(id, user_id) VALUES ('${SHOP}', '${U}');
      INSERT INTO public.ussd_shop_token_purchases(id, shop_code_id, shop_id, amount_paid, payment_method, paystack_reference, payment_status, created_at) VALUES
        ('${id(93)}', '${id(920)}', '${SHOP}', 20.0, 'wallet', NULL, 'completed', '${iso(60)}'),
        ('${id(94)}', '${id(921)}', '${SHOP}', 20.0, 'wallet', NULL, 'completed', '${iso(59)}'),
        ('${id(95)}', '${id(922)}', '${SHOP}', 20.0, 'momo', 'USSD-SHOP-1', 'completed', '${iso(58)}'),
        ('${id(96)}', '${id(923)}', '${SHOP}', 20.0, 'momo', 'USSD-SHOP-2', 'completed', '${iso(57)}'),
        ('${id(97)}', '${id(924)}', '${SHOP}', 20.0, 'momo', 'USSD-SHOP-3', 'pending', '${iso(56)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES
        ('${U}', 'debit', 'ussd_shop_activation', '${id(920)}', 20.0), ('${U}', 'debit', 'whatsapp_shop_activation', '${id(921)}', 20.0);
      INSERT INTO public.payment_attempts(reference, status) VALUES ('USSD-SHOP-1', 'completed');`)
    expect(await ev(db, "ussd_shop_token_purchases")).toMatchObject({ evaluated: 5, fails: 1 })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H1", subject_id: id(96), verdict: "fail" })
  }, 60_000)

  it("subscription: dealer plan paid 51.50 with fee 1.50 against price 50 is clean; paid 40 is an H2 fail", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.user_subscriptions(id, user_id, plan_id, amount_paid, payment_reference, status, created_at) VALUES
        ('${id(101)}', '${U}', '${PLAN}', 51.5, 'SUB-OK', 'active', '${iso(60)}'),
        ('${id(102)}', '${U}', '${PLAN}', 40.0, 'SUB-LOW', 'active', '${iso(59)}');
      INSERT INTO public.wallet_payments(user_id, reference, order_type, status, amount, fee) VALUES
        ('${U}', 'SUB-OK', 'dealer_upgrade', 'completed', 51.5, 1.5), ('${U}', 'SUB-LOW', 'dealer_upgrade', 'completed', 40.0, 1.5);`)
    expect(await ev(db, "user_subscriptions")).toMatchObject({ evaluated: 2, fails: 1 })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H2", subject_table: "user_subscriptions", subject_id: id(102), verdict: "fail", reason: "below admin price" })
    expect(Number(e[0].detail.paid)).toBe(38.5)
    expect(Number(e[0].detail.floor)).toBe(50)
  }, 60_000)

  it("subscription: no wallet_payments evidence is an H1 fail; a paid Hubtel payment is accepted", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.user_subscriptions(id, user_id, plan_id, amount_paid, payment_reference, status, created_at) VALUES
        ('${id(103)}', '${U}', '${PLAN}', 50.0, 'SUB-NONE', 'active', '${iso(60)}'),
        ('${id(104)}', '${U}', '${PLAN}', 50.0, 'abcdef0123456789abcdef0123456789', 'active', '${iso(59)}'),
        ('${id(105)}', '${U}', '${PLAN}', 50.0, NULL, 'active', '${iso(58)}'),
        ('${id(106)}', '${U}', '${PLAN}', 50.0, 'SUB-OLD', 'expired', '${iso(57)}');
      INSERT INTO public.hubtel_payments(reference, status) VALUES ('abcdef0123456789abcdef0123456789', 'paid');`)
    expect(await ev(db, "user_subscriptions")).toMatchObject({ evaluated: 4, fails: 2 })
    expect((await events(db)).map((x: any) => `${x.rule}:${x.subject_id}`).sort()).toEqual([`H1:${id(103)}`, `H1:${id(105)}`].sort())
  }, 60_000)

  it("subscription: plan_id NULL + amount 0 is exempt 'prize' with a role_upgrade delivery, an H1 fail without one", async () => {
    const db = await fresh()
    const U2 = id(2)
    await db.exec(`
      INSERT INTO public.users(id, role) VALUES ('${U2}', 'user');
      INSERT INTO public.user_subscriptions(id, user_id, plan_id, amount_paid, payment_reference, status, created_at) VALUES
        ('${id(111)}', '${U}', NULL, 0, 'LB-1', 'active', '${iso(60)}'),
        ('${id(112)}', '${U2}', NULL, 0, 'LB-2', 'active', '${iso(59)}');
      INSERT INTO public.leaderboard_deliveries(user_id, prize_type, order_table, order_id) VALUES ('${U}', 'role_upgrade', NULL, NULL), ('${U2}', 'airtime', 'airtime_orders', '${id(999)}');`)
    expect(await ev(db, "user_subscriptions")).toMatchObject({ evaluated: 2, fails: 1, exempt: 1 })
    const e = await events(db)
    expect(e.find((x: any) => x.subject_id === id(111))).toMatchObject({ rule: "H1", verdict: "exempt", reason: "prize" })
    expect(e.find((x: any) => x.subject_id === id(112))).toMatchObject({ rule: "H1", verdict: "fail" })
  }, 60_000)

  it("fail -> pass: a late debit clears the event and closes the shadow case; removing it reopens the case", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.afa_orders(id, user_id, transaction_code, amount, status, created_at) VALUES ('${id(121)}', '${U}', 'AFA-L', 30.0, 'completed', '${iso(60)}')`)
    await ev(db, "afa_orders")
    expect(await events(db)).toHaveLength(1)
    expect(await caseStatus(db, id(121))).toBe("shadow")
    await db.exec(`INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'afa_registration', 'AFA-L', 30.0)`)
    await ev(db, "afa_orders")
    expect(await events(db)).toHaveLength(0)
    expect(await caseStatus(db, id(121))).toBe("cleared")
    await db.exec(`DELETE FROM public.transactions WHERE reference_id = 'AFA-L'`)
    await ev(db, "afa_orders")
    expect(await events(db)).toHaveLength(1)
    expect(await caseStatus(db, id(121))).toBe("shadow")
  }, 60_000)

  it("keyset paging over 7 rows with p_limit 3 evaluates 3 + 3 + 1, once each (shared created_at exercises the id tie-break)", async () => {
    const db = await fresh()
    const T = iso(100)
    const vals = [1, 2, 3, 4, 5, 6, 7]
      .map((n, i) => `('${id(n + 200)}', '${U}', 10.0, 'completed', '${i < 3 ? T : iso(90 - i)}')`)
      .join(",")
    await db.exec(`INSERT INTO public.airtime_orders(id, user_id, total_paid, status, created_at) VALUES ${vals}`)
    const seen: string[] = []
    let cursor: [string | null, string | null] = [null, null]
    const sizes: number[] = []
    let last: any
    for (let i = 0; i < 3; i++) {
      const before = (await events(db)).length
      last = await ev(db, "airtime_orders", cursor, 3)
      sizes.push(last.evaluated)
      seen.push(...(await events(db)).slice(before).map((x: any) => x.subject_id))
      cursor = [last.next_ts, last.next_id]
    }
    expect(sizes).toEqual([3, 3, 1])
    expect(last.done).toBe(true)
    expect(new Set(seen).size).toBe(7)
    expect(seen).toHaveLength(7)
  }, 60_000)

  it("p_limit is clamped to 1..1000", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.airtime_orders(id, user_id, total_paid, status, created_at) VALUES
      ('${id(131)}', '${U}', 10.0, 'completed', '${iso(60)}'), ('${id(132)}', '${U}', 10.0, 'completed', '${iso(59)}')`)
    const r = await ev(db, "airtime_orders", [null, null], 0)
    expect(r.evaluated).toBe(1)
    expect(r.done).toBe(false)
  }, 60_000)

  it("event detail holds numbers and flags only (no phone, name or email keys)", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.airtime_orders(id, user_id, total_paid, status, created_at) VALUES ('${id(141)}', '${U}', 10.0, 'completed', '${iso(60)}');
      INSERT INTO public.hubtel_bill_orders(id, user_id, reference_code, amount, status, payment_status, created_at) VALUES ('${id(142)}', '${U}', 'B-X', 10.0, 'completed', 'paid', '${iso(60)}');`)
    await ev(db, "airtime_orders")
    await ev(db, "hubtel_bill_orders")
    for (const e of await events(db)) {
      for (const k of Object.keys(e.detail)) expect(k).not.toMatch(/phone|name|email|msisdn/i)
      for (const v of Object.values(e.detail)) expect(["number", "boolean", "string"]).toContain(typeof v)
    }
  }, 60_000)
})
