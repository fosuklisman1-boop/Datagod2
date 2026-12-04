// migrations/0210_fraud_guard_rules_credits.sql and its self-test, run in PGlite (WASM Postgres). Nothing here touches a real database.
import { describe, it, expect } from "vitest"
import { readFileSync } from "fs"
import { join } from "path"
import { buildRunString, code } from "../ai-console/migration-0189-run"

const read = (f: string) => readFileSync(join(process.cwd(), "migrations", f), "utf8").replace(/\r\n/g, "\n")
const FILE = "0210_fraud_guard_rules_credits.sql"
const SELFTEST_FILE = "0210_fraud_guard_rules_credits.selftest.sql"
const migration = () => read(FILE)
const FUNCS = ["fraud_guard_eval_credits(timestamptz, text, int)", "fraud_guard_eval_roles(int)", "fraud_guard_order_status(text, uuid)"]

describe("0210 migration text", () => {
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
    expect(code(run).trimEnd()).toMatch(/RAISE EXCEPTION 'SELFTEST_OK 0210';\s*END\s*\$selftest\$;$/)
  })

  it("is SECURITY DEFINER with a pinned search_path and service-role-only grants for every function", () => {
    const c = code(migration())
    for (const f of FUNCS) {
      const esc = f.replace(/[()]/g, "\\$&")
      expect(c).toMatch(new RegExp(`REVOKE EXECUTE ON FUNCTION public\\.${esc} FROM PUBLIC, anon, authenticated`))
      expect(c).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${esc} TO service_role`))
    }
    expect((c.match(/SECURITY DEFINER SET search_path = public/g) ?? []).length).toBe(FUNCS.length)
  })

  it("reuses the earlier helpers instead of redefining them", () => {
    const c = code(migration())
    for (const fn of ["fraud_guard_record", "fraud_guard_settle", "fraud_guard_clear", "fraud_guard_close_case", "fraud_guard_v"]) {
      expect(c).not.toMatch(new RegExp(`CREATE (OR REPLACE )?FUNCTION public\\.${fn}\\b`))
    }
  })

  it("clamps the limit, keysets on (lb_ts(created_at), id::text) and never uses a plain created_at comparison", () => {
    const c = code(migration())
    expect(c).toContain("greatest(1, least(coalesce(p_limit, 300), 1000))")
    expect(c).toContain("(public.lb_ts(t.created_at), t.id::text) > (v_from_ts, v_from_id)")
    expect(c).toContain("ORDER BY public.lb_ts(t.created_at), t.id::text")
    expect(c).toContain("FOR UPDATE SKIP LOCKED")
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
// Columns mirror the real tables (migrations + the code that writes the rows); only what 0207-0210 touch.
const STUBS = `
  CREATE TABLE public.users(id uuid PRIMARY KEY, role text, is_suspended boolean DEFAULT false, pricing_mode text NOT NULL DEFAULT 'role', created_at timestamptz DEFAULT now());
  CREATE TABLE public.app_settings(signup_default_role text NOT NULL DEFAULT 'user'); -- singleton row (migrations/20260524_add_signup_default_role.sql)
  CREATE TABLE public.packages(id uuid PRIMARY KEY, price numeric, dealer_price numeric); -- 0208 helpers (SQL-language, checked at create)
  CREATE TABLE public.role_package_prices(role_id uuid, package_id uuid, price numeric);
  CREATE TABLE public.user_package_prices(user_id uuid, package_id uuid, price numeric);
  CREATE FUNCTION public.role_price_for(p_role text, p_package uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN p_role = 'dealer' THEN p.dealer_price ELSE p.price END FROM public.packages p WHERE p.id = p_package $$;
  CREATE TABLE public.transactions(id uuid DEFAULT gen_random_uuid(), user_id uuid, type text, source text, reference_id text, amount numeric,
    status text DEFAULT 'completed', created_at timestamptz DEFAULT now());
  CREATE TABLE public.wallet_payments(id uuid DEFAULT gen_random_uuid(), user_id uuid, reference text, order_id uuid, order_type text, status text,
    amount numeric, fee numeric, amount_received numeric);
  CREATE TABLE public.order_refunds(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_table text, order_id uuid, status text, amount numeric, wallet_user_id uuid);
  CREATE TABLE public.shop_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_status text, shop_id uuid, parent_shop_id uuid, profit_amount numeric, parent_profit_amount numeric, total_price numeric);
  CREATE TABLE public.ussd_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_status text);
  CREATE TABLE public.ussd_shop_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_status text);
  CREATE TABLE public.orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text); -- 0207 also adds orders.batch_reference
  CREATE TABLE public.api_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text);
  CREATE TABLE public.airtime_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, total_paid numeric, status text);
  CREATE TABLE public.hubtel_bill_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, amount numeric, paid_amount numeric, status text);
  CREATE TABLE public.hubtel_data_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, amount numeric, paid_amount numeric, status text);
  CREATE TABLE public.results_checker_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, reference_code text, total_paid numeric, status text);
  CREATE TABLE public.results_check_requests(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, payment_reference text);
  CREATE TABLE public.sms_unit_transactions(id bigserial PRIMARY KEY, ref text);
  CREATE TABLE public.admin_audit_log(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), admin_id uuid, action text, target_user_id uuid, old_value jsonb, new_value jsonb, created_at timestamptz DEFAULT now());
  CREATE TABLE public.leaderboard_deliveries(result_id uuid, user_id uuid, prize_type text, order_table text, order_id text);
  CREATE TABLE public.momo_transactions(transaction_id text, status text, claimed_by uuid, amount numeric, net_amount numeric);
  CREATE TABLE public.user_subscriptions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, status text, end_date timestamptz,
    created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
  CREATE TABLE public.user_shops(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, parent_shop_id uuid, created_at timestamptz DEFAULT now());
  CREATE FUNCTION public.lb_ts(ts timestamp) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$ SELECT ts AT TIME ZONE 'UTC' $$;
  CREATE FUNCTION public.lb_ts(ts timestamptz) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$ SELECT ts $$;`

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const U = id(1) // the wallet owner
const V = id(2) // someone else
const iso = (minsAgo: number) => new Date(Date.now() - minsAgo * 60_000).toISOString()

async function boot(): Promise<any> {
  const db = new PGliteCtor()
  await db.exec(ROLES)
  await db.exec(STUBS)
  await db.exec(read("0207_fraud_guard_core.sql"))
  await db.exec(read("0208_fraud_guard_rules_data.sql"))
  await db.exec(read("0209_fraud_guard_rules_products.sql"))
  return db
}
async function fresh(): Promise<any> {
  const db = await boot()
  await db.exec(migration())
  await db.exec(`INSERT INTO public.users(id, role) VALUES ('${U}', 'user'), ('${V}', 'user');`)
  return db
}
const events = async (db: any) =>
  (await db.query("select rule, subject_table, subject_id, verdict, reason, detail from public.fraud_guard_events order by id")).rows
const credits = async (db: any, after: [string | null, string | null] = [null, null], limit = 300) =>
  (await db.query("select public.fraud_guard_eval_credits($1::timestamptz, $2::text, $3::int) as r", [after[0], after[1], limit])).rows[0].r
const roles = async (db: any, limit = 300) => (await db.query("select public.fraud_guard_eval_roles($1::int) as r", [limit])).rows[0].r
const caseStatus = async (db: any, sid: string) => (await db.query("select status from public.fraud_cases where subject_id = $1", [sid])).rows[0]?.status
// one credit transaction, written `minsAgo` minutes ago; returns its id
async function credit(db: any, o: { user?: string; type?: string; source: string; ref: string | null; amount: number; status?: string; minsAgo?: number }) {
  const r = await db.query(
    `INSERT INTO public.transactions(user_id, type, source, reference_id, amount, status, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::text AS id`,
    [o.user ?? U, o.type ?? "credit", o.source, o.ref, o.amount, o.status ?? "completed", iso(o.minsAgo ?? 60)],
  )
  return r.rows[0].id as string
}

describe.skipIf(!PGliteCtor)("0210 in PGlite", () => {
  it("the self-rolling-back run string reports SELFTEST_OK and leaves no function behind", async () => {
    const db = await boot()
    await expect(db.exec(buildRunString(migration(), read(SELFTEST_FILE)))).rejects.toThrow(/^SELFTEST_OK 0210/)
    await db.exec("ROLLBACK")
    const r = await db.query("select to_regprocedure('public.fraud_guard_eval_credits(timestamptz,text,int)') as f")
    expect(r.rows[0].f).toBeNull()
  }, 60_000)

  it("applies twice and returns the documented JSON shape on empty tables", async () => {
    const db = await fresh()
    await db.exec(migration())
    expect(await credits(db)).toMatchObject({ evaluated: 0, fails: 0, exempt: 0, next_ts: null, next_id: null, done: true })
    expect(await roles(db)).toMatchObject({ evaluated: 0, fails: 0, done: true })
  }, 60_000)

  it("the evaluators are not executable by anon or authenticated", async () => {
    const db = await fresh()
    const r = await db.query(`select has_function_privilege('anon', 'public.fraud_guard_eval_credits(timestamptz,text,int)', 'EXECUTE') as a,
      has_function_privilege('authenticated', 'public.fraud_guard_eval_roles(int)', 'EXECUTE') as b,
      has_function_privilege('service_role', 'public.fraud_guard_eval_roles(int)', 'EXECUTE') as c`)
    expect(r.rows[0]).toEqual({ a: false, b: false, c: true })
  }, 60_000)

  // ---------------- C1 ----------------
  it("C1: a completed payment (received 102, fee 2) backs a credit of 100; 101 is 'credited more than received'", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.wallet_payments(user_id, reference, status, amount, fee, amount_received) VALUES
      ('${U}', 'PSK-1', 'completed', 102, 2, 102), ('${U}', 'PSK-2', 'completed', 102, 2, 102)`)
    await credit(db, { source: "wallet_topup", ref: "PSK-1", amount: 100 })
    const bad = await credit(db, { source: "wallet_topup", ref: "PSK-2", amount: 101, minsAgo: 59 })
    expect(await credits(db)).toMatchObject({ evaluated: 2, fails: 1 })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "C1", subject_table: "transactions", subject_id: bad, verdict: "fail", reason: "credited more than received" })
  }, 60_000)

  it("C1: no payment row, a pending one, another user's, or no amount_received falling back to gross - fee", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.wallet_payments(user_id, reference, status, amount, fee, amount_received) VALUES
      ('${U}', 'PSK-P', 'pending', 50, 0, NULL), ('${V}', 'PSK-V', 'completed', 50, 0, 50), ('${U}', 'PSK-N', 'completed', 52, 2, NULL)`)
    const bad = [
      await credit(db, { source: "wallet_topup", ref: "PSK-NONE", amount: 50, minsAgo: 60 }),
      await credit(db, { source: "wallet_topup", ref: "PSK-P", amount: 50, minsAgo: 59 }),
      await credit(db, { source: "wallet_topup", ref: "PSK-V", amount: 50, minsAgo: 58 }),
    ]
    await credit(db, { source: "wallet_topup", ref: "PSK-N", amount: 50, minsAgo: 57 }) // gross 52 - fee 2 = 50: fine
    await credits(db)
    const e = await events(db)
    expect(e.map((x: any) => x.subject_id).sort()).toEqual([...bad].sort())
    expect(e.every((x: any) => x.rule === "C1" && x.reason === "no completed payment")).toBe(true)
  }, 60_000)

  it("C1: a failed top-up log line (status failed) moved no money and is not evaluated", async () => {
    const db = await fresh()
    await credit(db, { source: "wallet_topup", ref: "PSK-F", amount: 50, status: "failed" })
    expect(await credits(db)).toMatchObject({ evaluated: 1, fails: 0 })
    expect(await events(db)).toHaveLength(0)
  }, 60_000)

  it("C1: a verdict that later holds (the payment completes) is cleared and its case closes", async () => {
    const db = await fresh()
    const tx = await credit(db, { source: "wallet_topup", ref: "PSK-L", amount: 50 })
    await credits(db)
    expect(await events(db)).toHaveLength(1)
    expect(await caseStatus(db, tx)).toBe("shadow")
    await db.exec(`INSERT INTO public.wallet_payments(user_id, reference, status, amount, fee, amount_received) VALUES ('${U}', 'PSK-L', 'completed', 50, 0, 50)`)
    await credits(db)
    expect(await events(db)).toHaveLength(0)
    expect(await caseStatus(db, tx)).toBe("cleared")
  }, 60_000)

  // ---------------- C2 + H3 ----------------
  it("C2: order_refund with a completed order_refunds row is clean; without a row it fails", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.shop_orders(id, order_status) VALUES ('${id(11)}', 'refunded');
      INSERT INTO public.order_refunds(id, order_table, order_id, status, amount, wallet_user_id) VALUES ('${id(21)}', 'shop_orders', '${id(11)}', 'completed', 30, '${U}')`)
    await credit(db, { source: "order_refund", ref: `REFUND_${id(21)}`, amount: 30 })
    const bad = await credit(db, { source: "order_refund", ref: `REFUND_${id(22)}`, amount: 30, minsAgo: 59 })
    expect(await credits(db)).toMatchObject({ evaluated: 2, fails: 1 })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "C2", subject_id: bad, verdict: "fail", reason: "no refund record" })
  }, 60_000)

  it("C2: a refund row that is not completed, paid to another wallet, or smaller than the credit fails", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.order_refunds(id, order_table, order_id, status, amount, wallet_user_id) VALUES
      ('${id(31)}', 'shop_orders', '${id(41)}', 'processing', 30, '${U}'),
      ('${id(32)}', 'shop_orders', '${id(42)}', 'completed', 30, '${V}'),
      ('${id(33)}', 'shop_orders', '${id(43)}', 'completed', 20, '${U}')`)
    for (const n of [31, 32, 33]) await credit(db, { source: "order_refund", ref: `REFUND_${id(n)}`, amount: 30, minsAgo: 60 - n })
    await credits(db)
    expect((await events(db)).map((x: any) => x.reason).sort()).toEqual(["refund exceeds record", "refund paid to another wallet", "refund record not completed"])
  }, 60_000)

  it("H3: a refund whose order is still completed is an H3 fail on the ORDER; it clears when the order stops being completed", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.shop_orders(id, order_status) VALUES ('${id(12)}', 'completed');
      INSERT INTO public.order_refunds(id, order_table, order_id, status, amount, wallet_user_id) VALUES ('${id(23)}', 'shop_orders', '${id(12)}', 'completed', 30, '${U}')`)
    await credit(db, { source: "order_refund", ref: `REFUND_${id(23)}`, amount: 30 })
    expect(await credits(db)).toMatchObject({ evaluated: 1, fails: 1 })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H3", subject_table: "shop_orders", subject_id: id(12), verdict: "fail", reason: "refunded but delivered" })
    expect(await caseStatus(db, id(12))).toBe("shadow")
    await db.exec(`UPDATE public.shop_orders SET order_status = 'refunded' WHERE id = '${id(12)}'`)
    await credits(db)
    expect(await events(db)).toHaveLength(0)
    expect(await caseStatus(db, id(12))).toBe("cleared")
  }, 60_000)

  it("C2: bill and standard-bundle refunds: refunded/failed orders are clean; a completed order is an H3 on the order; an in-flight one fails", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.hubtel_bill_orders(id, user_id, amount, paid_amount, status) VALUES
        ('${id(51)}', '${U}', 20, 19, 'refunded'), ('${id(52)}', '${U}', 20, NULL, 'completed'), ('${id(53)}', '${U}', 20, NULL, 'processing'), ('${id(54)}', '${V}', 20, NULL, 'failed');
      INSERT INTO public.hubtel_data_orders(id, user_id, amount, paid_amount, status) VALUES ('${id(61)}', '${U}', 10, 9.5, 'failed'), ('${id(62)}', '${U}', 10, 9.5, 'completed')`)
    await credit(db, { source: "bill_refund", ref: `bill-refund-${id(51)}`, amount: 19, minsAgo: 60 })
    await credit(db, { source: "bill_refund", ref: `bill-refund-${id(52)}`, amount: 20, minsAgo: 59 })
    await credit(db, { source: "bill_refund", ref: `bill-refund-${id(53)}`, amount: 20, minsAgo: 58 })
    await credit(db, { source: "bill_refund", ref: `bill-refund-${id(54)}`, amount: 20, minsAgo: 57 })
    await credit(db, { source: "standard_bundle_refund", ref: `data-refund-${id(61)}`, amount: 9.5, minsAgo: 56 })
    await credit(db, { source: "standard_bundle_refund", ref: `data-refund-${id(62)}`, amount: 9.5, minsAgo: 55 })
    await credits(db)
    const got = (await events(db)).map((x: any) => `${x.rule}:${x.subject_table}:${x.subject_id}:${x.reason}`).sort()
    expect(got).toEqual([
      `C2:transactions:${(await db.query("select id::text from public.transactions where reference_id = $1", [`bill-refund-${id(53)}`])).rows[0].id}:order not failed`,
      `C2:transactions:${(await db.query("select id::text from public.transactions where reference_id = $1", [`bill-refund-${id(54)}`])).rows[0].id}:refund paid to another user`,
      `H3:hubtel_bill_orders:${id(52)}:refunded but delivered`,
      `H3:hubtel_data_orders:${id(62)}:refunded but delivered`,
    ].sort())
  }, 60_000)

  it("C2: airtime refund: clean when the order is failed; twice for the same order is 'refunded twice'; a completed order is H3", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.airtime_orders(id, user_id, total_paid, status) VALUES
      ('${id(71)}', '${U}', 10, 'failed'), ('${id(72)}', '${U}', 10, 'failed'), ('${id(73)}', '${U}', 10, 'completed')`)
    await credit(db, { source: "airtime_refund", ref: id(71), amount: 10, minsAgo: 60 })
    await credit(db, { source: "airtime_refund", ref: id(72), amount: 10, minsAgo: 59 })
    await credit(db, { source: "airtime_refund", ref: id(72), amount: 10, minsAgo: 58, user: V }) // same reference again (other ledger row)
    await credit(db, { source: "airtime_refund", ref: id(73), amount: 10, minsAgo: 57 })
    await credits(db)
    const e = await events(db)
    expect(e.filter((x: any) => x.reason === "refunded twice")).toHaveLength(2)
    expect(e.find((x: any) => x.rule === "H3")).toMatchObject({ subject_table: "airtime_orders", subject_id: id(73) })
    expect(e.some((x: any) => x.subject_table === "transactions" && x.reason === "no order")).toBe(false)
  }, 60_000)

  it("C2: results checker refund by reference_code (or order id); pending order fails; results_check_refund with no row is 'unknown' and opens no case", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.results_checker_orders(id, user_id, reference_code, total_paid, status) VALUES
      ('${id(81)}', '${U}', 'RC-1', 12, 'failed'), ('${id(82)}', '${U}', 'RC-2', 12, 'pending'), ('${id(83)}', '${U}', NULL, 12, 'failed');
      INSERT INTO public.results_check_requests(user_id, payment_reference) VALUES ('${U}', 'RCK-HAS')`)
    await credit(db, { source: "results_checker_refund", ref: "refund-RC-1", amount: 12, minsAgo: 60 })
    const pend = await credit(db, { source: "results_checker_refund", ref: "refund-RC-2", amount: 12, minsAgo: 59 })
    await credit(db, { source: "results_checker_refund", ref: `refund-${id(83)}`, amount: 12, minsAgo: 58 })
    const unk = await credit(db, { source: "results_check_refund", ref: "refund-RCK-GONE", amount: 12, minsAgo: 57 })
    await credit(db, { source: "results_check_refund", ref: "refund-RCK-HAS", amount: 12, minsAgo: 56 })
    await credits(db)
    const e = await events(db)
    expect(e).toHaveLength(3)
    expect(e.find((x: any) => x.subject_id === pend)).toMatchObject({ rule: "C2", verdict: "fail", reason: "order not failed" })
    expect(e.find((x: any) => x.subject_id === unk)).toMatchObject({ rule: "C2", verdict: "unknown", reason: "no durable trace of this refund" })
    expect(e.filter((x: any) => x.reason === "refund despite request row")).toHaveLength(1)
    expect(await caseStatus(db, unk)).toBeUndefined()
  }, 60_000)

  it("C2: clawback undo needs the matching clawback debit; sms_refund is clean when no units row has the wallet ref", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES
      ('${U}', 'debit', 'refund_clawback', 'REFUND_CLAWBACK_${id(91)}_${id(92)}', 15);
      INSERT INTO public.sms_unit_transactions(ref) VALUES ('wallet-qty-issued')`)
    await credit(db, { source: "refund_clawback_undo", ref: `REFUND_CLAWBACK_UNDO_${id(91)}_${id(92)}`, amount: 15, minsAgo: 60 })
    const orphan = await credit(db, { source: "refund_clawback_undo", ref: `REFUND_CLAWBACK_UNDO_${id(93)}_${id(92)}`, amount: 15, minsAgo: 59 })
    await credit(db, { source: "sms_refund", ref: "sms-refund-wallet-qty-never", amount: 5, minsAgo: 58 })
    const issued = await credit(db, { source: "sms_refund", ref: "sms-refund-wallet-qty-issued", amount: 5, minsAgo: 57 })
    await credits(db)
    const e = await events(db)
    expect(e.map((x: any) => `${x.subject_id}:${x.reason}`).sort()).toEqual([`${orphan}:no matching clawback`, `${issued}:units were issued`].sort())
  }, 60_000)

  it("C2: wallet_debit_refund is unknown (no case) for the payer shop owner's honest refund; fail otherwise", async () => {
    const db = await fresh()
    const att = (n: number) => id(300 + n) // per-attempt uuid
    const shopU = id(71), shopV = id(72)
    await db.exec(`INSERT INTO public.user_shops(id, user_id) VALUES ('${shopU}', '${U}'), ('${shopV}', '${V}');
      INSERT INTO public.shop_orders(id, order_status, shop_id, total_price) VALUES
        ('${id(81)}', 'pending', '${shopU}', 10), ('${id(82)}', 'pending', '${shopU}', 10), ('${id(83)}', 'pending', '${shopV}', 10);
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'wallet_debit', '${id(82)}', 10)`)
    const ref = (o: number, n: number) => `refund-wallet-debit-${id(o)}-${att(n)}`
    const ok = await credit(db, { source: "wallet_debit_refund", ref: ref(81, 1), amount: 10, minsAgo: 60 })
    const okTol = await credit(db, { source: "wallet_debit_refund", ref: ref(81, 2), amount: 10.005, minsAgo: 59 })
    const wrongUser = await credit(db, { source: "wallet_debit_refund", ref: ref(83, 3), amount: 10, minsAgo: 58 })
    const over = await credit(db, { source: "wallet_debit_refund", ref: ref(81, 4), amount: 50, minsAgo: 57 })
    const noOrder = await credit(db, { source: "wallet_debit_refund", ref: ref(99, 5), amount: 10, minsAgo: 56 })
    const withDebit = await credit(db, { source: "wallet_debit_refund", ref: ref(82, 6), amount: 10, minsAgo: 55 })
    expect(await credits(db)).toMatchObject({ evaluated: 6, fails: 3 })
    const e = await events(db)
    expect(e.every((x: any) => x.rule === "C2")).toBe(true)
    const by = Object.fromEntries(e.map((x: any) => [x.subject_id, `${x.verdict}:${x.reason}`]))
    expect(by[ok]).toBe("unknown:refund after failed debit record")
    expect(by[okTol]).toBe("unknown:refund after failed debit record")
    expect(by[wrongUser]).toBe("fail:refund to a non-owner")
    expect(by[over]).toBe("fail:refund exceeds order")
    expect(by[noOrder]).toBe("fail:no order")
    expect(by[withDebit]).toBe("unknown:refund despite debit row")
    expect(await caseStatus(db, ok)).toBeUndefined()
    expect(await caseStatus(db, withDebit)).toBeUndefined()
  }, 60_000)

  // ---------------- C3-C7 ----------------
  it("C3: an admin credit with an audit row 30 s later is clean; none is a fail", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.transactions(user_id, type, source, reference_id, amount, created_at) VALUES
      ('${U}', 'admin_credit', 'admin_operation', 'ADMIN_CREDIT_a', 50, '${iso(60)}'),
      ('${V}', 'admin_credit', 'admin_operation', 'ADMIN_CREDIT_b', 50, '${iso(60)}');
      INSERT INTO public.admin_audit_log(admin_id, action, target_user_id, new_value, created_at) VALUES
        ('${id(5)}', 'wallet_credit', '${U}', '{"reference_id":"ADMIN_CREDIT_a"}', '${new Date(Date.now() - 59.5 * 60_000).toISOString()}')`)
    expect(await credits(db)).toMatchObject({ evaluated: 2, fails: 1 })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "C3", verdict: "fail", reason: "no admin audit record" })
  }, 60_000)

  it("C3: an audit row for the same user that names a different reference_id does not back the credit", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.transactions(user_id, type, source, reference_id, amount, created_at) VALUES ('${U}', 'admin_credit', 'admin_operation', 'ADMIN_CREDIT_x', 50, '${iso(60)}');
      INSERT INTO public.admin_audit_log(admin_id, action, target_user_id, new_value, created_at) VALUES
        ('${id(5)}', 'wallet_credit', '${U}', '{"reference_id":"ADMIN_CREDIT_other"}', '${iso(60)}'),
        ('${id(5)}', 'wallet_credit', '${U}', '{}', '${iso(60)}')`)
    await credits(db)
    expect((await events(db))[0]).toMatchObject({ rule: "C3", verdict: "fail" })
  }, 60_000)

  it("C6: shop order owner and recoverable amount are enforced", async () => {
    const db = await fresh()
    const [shopU, shopV, parent] = [id(201), id(202), id(203)]
    await db.exec(`INSERT INTO public.user_shops(id, user_id) VALUES ('${shopU}', '${U}'), ('${shopV}', '${V}'), ('${parent}', '${V}');
      INSERT INTO public.shop_orders(id, order_status, shop_id, parent_shop_id, profit_amount, parent_profit_amount) VALUES
        ('${id(211)}', 'completed', '${shopU}', NULL, 5, NULL),
        ('${id(212)}', 'completed', '${shopV}', NULL, 5, NULL),
        ('${id(213)}', 'completed', '${shopU}', NULL, 5, NULL),
        ('${id(214)}', 'completed', '${shopU}', '${parent}', 2, 5)`)
    await credit(db, { source: "debt_recovery", ref: `RECOVERY_FOR_ORDER_${id(211)}`, amount: 5, minsAgo: 60 })
    const wrongOwner = await credit(db, { source: "debt_recovery", ref: `RECOVERY_FOR_ORDER_${id(212)}`, amount: 5, minsAgo: 59 })
    const tooMuch = await credit(db, { source: "debt_recovery", ref: `RECOVERY_FOR_ORDER_${id(213)}`, amount: 5.5, minsAgo: 58 })
    // the parent's share is credited to the parent shop owner (V) up to the parent profit
    await credit(db, { source: "debt_recovery", ref: `RECOVERY_FOR_ORDER_${id(214)}`, amount: 5, minsAgo: 57, user: V })
    await credits(db)
    const by = Object.fromEntries((await events(db)).map((x: any) => [x.subject_id, `${x.rule}:${x.reason}`]))
    expect(by[wrongOwner]).toBe("C6:recovery paid to a non-owner")
    expect(by[tooMuch]).toBe("C6:recovery exceeds profit")
    expect(Object.keys(by)).toHaveLength(2)
  }, 60_000)

  it("C6: a second debt_recovery credit with the same reference for the same user is 'recovered twice'", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.user_shops(id, user_id) VALUES ('${id(201)}', '${U}');
      INSERT INTO public.shop_orders(id, order_status, shop_id, profit_amount) VALUES ('${id(211)}', 'completed', '${id(201)}', 5)`)
    await credit(db, { source: "debt_recovery", ref: `RECOVERY_FOR_ORDER_${id(211)}`, amount: 5, minsAgo: 60 })
    await credit(db, { source: "debt_recovery", ref: `RECOVERY_FOR_ORDER_${id(211)}`, amount: 5, minsAgo: 59 })
    await credits(db)
    expect((await events(db)).map((x: any) => x.reason)).toEqual(["recovered twice", "recovered twice"])
  }, 60_000)

  it("I3: a credit that was a fail and is then marked failed has its stale event cleared", async () => {
    const db = await fresh()
    const tx = await credit(db, { source: "wallet_topup", ref: "PSK-STALE", amount: 50 })
    await credits(db)
    expect(await events(db)).toHaveLength(1)
    await db.exec(`UPDATE public.transactions SET status = 'failed' WHERE id = '${tx}'`)
    await credits(db)
    expect(await events(db)).toHaveLength(0)
    expect(await caseStatus(db, tx)).toBe("cleared")
  }, 60_000)

  it("malformed references never raise and later rows are still evaluated", async () => {
    const db = await fresh()
    const UP = id(1).toUpperCase()
    const cases: [string, string | null][] = [
      ["order_refund", "REFUND_xyz"], ["order_refund", null], ["order_refund", `REFUND_${UP}`],
      ["bill_refund", "bill-refund-xyz"], ["bill_refund", null], ["bill_refund", `bill-refund-${UP}`],
      ["standard_bundle_refund", "data-refund-xyz"], ["standard_bundle_refund", null],
      ["airtime_refund", "xyz"], ["airtime_refund", null], ["airtime_refund", UP],
      ["results_checker_refund", "refund-"], ["results_checker_refund", null],
      ["results_check_refund", "refund-"], ["results_check_refund", null],
      ["refund_clawback_undo", "REFUND_CLAWBACK_UNDO_xyz"], ["refund_clawback_undo", null],
      ["sms_refund", "sms-refund-"], ["sms_refund", null],
      ["wallet_debit_refund", "refund-wallet-debit-xyz"], ["wallet_debit_refund", null], ["wallet_debit_refund", `refund-wallet-debit-${UP}-${UP}`],
      ["wallet_debit_refund", `refund-wallet-debit-${id(1)}`],
      ["leaderboard_prize", "LB-xyz"], ["leaderboard_prize", null], ["leaderboard_prize", `LB-${UP}`],
      ["momo_claim", "MOMO-"], ["momo_claim", null],
      ["debt_recovery", "RECOVERY_FOR_ORDER_xyz"], ["debt_recovery", null], ["debt_recovery", `RECOVERY_FOR_ORDER_${UP}`],
      ["admin_operation", null], ["wallet_topup", null],
    ]
    let i = 0
    for (const [source, ref] of cases) await credit(db, { source, ref, amount: 1, minsAgo: 200 - i++ })
    const last = await credit(db, { source: "mystery", ref: "AFTER", amount: 1, minsAgo: 20 })
    const res = await credits(db, [null, null], 1000)
    expect(res.evaluated).toBe(cases.length + 1)
    const e = await events(db)
    expect(e.some((x: any) => x.subject_id === last && x.rule === "C7")).toBe(true)
    // every malformed row ends as a fail or unknown verdict, none passes silently
    expect(e).toHaveLength(cases.length + 1)
  }, 60_000)

  it("C4/C5/C6: prize delivery, claimed MoMo payment and shop order are each the proof; missing proof fails", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.leaderboard_deliveries(result_id, user_id, prize_type) VALUES ('${id(101)}', '${U}', 'wallet_topup');
      INSERT INTO public.momo_transactions(transaction_id, status, claimed_by, amount, net_amount) VALUES
        ('12345678901', 'claimed', '${U}', 50, 49), ('22222222222', 'pending', NULL, 50, NULL)`)
    await credit(db, { source: "leaderboard_prize", ref: `LB-${id(101)}`, amount: 20, minsAgo: 60 })
    const lb = await credit(db, { source: "leaderboard_prize", ref: `LB-${id(102)}`, amount: 20, minsAgo: 59 })
    await credit(db, { source: "momo_claim", ref: "MOMO-12345678901", amount: 49, minsAgo: 58 })
    const m1 = await credit(db, { source: "momo_claim", ref: "MOMO-22222222222", amount: 49, minsAgo: 57 })
    const m2 = await credit(db, { source: "momo_claim", ref: "MOMO-12345678901", amount: 60, minsAgo: 56, user: U, status: "completed" })
    const dr = await credit(db, { source: "debt_recovery", ref: `RECOVERY_FOR_ORDER_${id(112)}`, amount: 5, minsAgo: 54 })
    await credits(db)
    const e = await events(db)
    const by = Object.fromEntries(e.map((x: any) => [x.subject_id, `${x.rule}:${x.reason}`]))
    expect(by[lb]).toBe("C4:no prize delivery")
    expect(by[m1]).toBe("C5:no claimed MoMo payment")
    expect(by[m2]).toBe("C5:credited more than claimed")
    expect(by[dr]).toBe("C6:no shop order")
    expect(e).toHaveLength(4)
  }, 60_000)

  it("C7: an unknown source fails with the source in the detail", async () => {
    const db = await fresh()
    const tx = await credit(db, { source: "mystery", ref: "X-1", amount: 5 })
    await credit(db, { source: "mystery", ref: "X-2", amount: 5, type: "debit" }) // debits are never looked at
    expect(await credits(db)).toMatchObject({ evaluated: 1, fails: 1 })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "C7", subject_id: tx, verdict: "fail", reason: "unknown credit source", detail: { source: "mystery" } })
  }, 60_000)

  it("a credit written 1 minute ago is not evaluated; the limit is clamped and the keyset pages without gaps", async () => {
    const db = await fresh()
    await credit(db, { source: "mystery", ref: "R-NEW", amount: 5, minsAgo: 1 })
    for (let i = 0; i < 5; i++) await credit(db, { source: "mystery", ref: `R-${i}`, amount: 5, minsAgo: 100 - i })
    const p1 = await credits(db, [null, null], 2)
    expect(p1).toMatchObject({ evaluated: 2, done: false })
    const p2 = await credits(db, [p1.next_ts, p1.next_id], 2)
    const p3 = await credits(db, [p2.next_ts, p2.next_id], 2)
    expect(p2.evaluated).toBe(2)
    expect(p3).toMatchObject({ evaluated: 1, done: true })
    expect(await events(db)).toHaveLength(5)
    expect((await credits(db, [null, null], 0)).evaluated).toBe(1) // a limit of 0 is clamped to 1
  }, 60_000)

  it("event detail carries no phone, name or email", async () => {
    const db = await fresh()
    await credit(db, { source: "mystery", ref: "P-1", amount: 5 })
    await credit(db, { source: "wallet_topup", ref: "P-2", amount: 5, minsAgo: 59 })
    await credits(db)
    const text = JSON.stringify((await events(db)).map((x: any) => x.detail))
    expect(text).not.toMatch(/phone|email|name|@|\b0\d{9}\b/i)
  }, 60_000)

  // ---------------- R1 ----------------
  it("R1: user -> dealer with no audit or subscription fails; with a subscription row it passes and evaluated_at is set", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.users(id, role) VALUES ('${id(7)}', 'user');
      UPDATE public.users SET role = 'dealer' WHERE id = '${U}';
      UPDATE public.users SET role = 'dealer' WHERE id = '${id(7)}';
      UPDATE public.fraud_guard_role_changes SET changed_at = now() - interval '30 minutes';
      INSERT INTO public.user_subscriptions(user_id, status, end_date, created_at, updated_at) VALUES ('${id(7)}', 'active', now() + interval '30 days', now() - interval '29 minutes', now() - interval '29 minutes')`)
    // the two signup inserts (U, V, 7) pass as signups; the update rows are the ones under test
    expect(await roles(db)).toMatchObject({ evaluated: 5, fails: 1, done: true })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "R1", subject_table: "fraud_guard_role_changes", verdict: "fail", reason: "role change without a source" })
    expect(e[0].detail).toEqual({ old_role: "user", new_role: "dealer", op: "update", db_user: expect.any(String) })
    expect(Number((await db.query("select count(*) c from public.fraud_guard_role_changes where evaluated_at IS NULL")).rows[0].c)).toBe(0)
  }, 60_000)

  it("R1: running twice evaluates nothing the second time; a change younger than 10 minutes waits", async () => {
    const db = await fresh()
    await db.exec(`UPDATE public.users SET role = 'dealer' WHERE id = '${U}'; UPDATE public.fraud_guard_role_changes SET changed_at = now() - interval '1 minute'`)
    expect(await roles(db)).toMatchObject({ evaluated: 0 })
    await db.exec(`UPDATE public.fraud_guard_role_changes SET changed_at = now() - interval '30 minutes'`)
    expect(await roles(db)).toMatchObject({ evaluated: 3, fails: 1 })
    expect(await roles(db)).toMatchObject({ evaluated: 0, fails: 0 })
    expect(await events(db)).toHaveLength(1)
  }, 60_000)

  it("R1: an admin audit row, a subscription, dealer expiry, sub-agent shop and shop delete are each a source; signup of an admin is not", async () => {
    const db = await fresh()
    // one role-change row per scenario, all logged 30 minutes ago; the evidence rows are stamped the same time
    const T = "now() - interval '30 minutes'"
    const ids = [3, 4, 5, 6, 7, 8, 9, 10].map(id)
    const [audit, sub, expiry, subAgent, deleted, orphanShop, nothing, adminSignup] = ids
    await db.exec(`DELETE FROM public.fraud_guard_role_changes;
      INSERT INTO public.fraud_guard_role_changes(user_id, old_role, new_role, op, changed_at) VALUES
        ('${audit}', 'user', 'admin', 'update', ${T}),
        ('${sub}', 'user', 'dealer', 'update', ${T}),
        ('${expiry}', 'dealer', 'user', 'update', ${T}),
        ('${subAgent}', 'user', 'sub_agent', 'update', ${T}),
        ('${deleted}', 'sub_agent', 'user', 'update', ${T}),
        ('${orphanShop}', 'user', 'sub_agent', 'update', ${T}),
        ('${nothing}', 'user', 'dealer', 'update', ${T}),
        ('${adminSignup}', NULL, 'admin', 'insert', ${T});
      INSERT INTO public.admin_audit_log(admin_id, action, target_user_id, new_value, created_at) VALUES ('${id(5)}', 'user_role_change', '${audit}', '{"role":"admin"}', ${T});
      INSERT INTO public.user_subscriptions(user_id, status, end_date, created_at, updated_at) VALUES ('${sub}', 'active', now() + interval '30 days', ${T}, ${T});
      INSERT INTO public.user_shops(user_id, parent_shop_id, created_at) VALUES ('${subAgent}', '${id(500)}', ${T}), ('${orphanShop}', NULL, ${T})`)
    expect(await roles(db, 1000)).toMatchObject({ evaluated: 8, fails: 3 })
    const flagged = (await events(db)).map((x: any) => `${x.detail.old_role}->${x.detail.new_role}:${x.detail.op}`).sort()
    expect(flagged).toEqual(["null->admin:insert", "user->dealer:update", "user->sub_agent:update"].sort())
    const who = (await db.query(`select c.user_id::text u from public.fraud_guard_role_changes c join public.fraud_guard_events e on e.subject_id = c.id::text order by 1`)).rows.map((r: any) => r.u)
    expect(who).toEqual([orphanShop, nothing, adminSignup].sort())
  }, 60_000)

  it("R1: with signup_default_role 'dealer', an insert of dealer and an insert of user then an update to dealer are signups; later promotions are not", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.app_settings(signup_default_role) VALUES ('dealer');
      DELETE FROM public.fraud_guard_role_changes;
      INSERT INTO public.users(id, role, created_at) VALUES ('${id(3)}', 'dealer', now() - interval '30 minutes'), ('${id(4)}', 'user', now() - interval '30 minutes'),
        ('${id(5)}', 'user', now() - interval '3 days');
      DELETE FROM public.fraud_guard_role_changes;
      INSERT INTO public.fraud_guard_role_changes(user_id, old_role, new_role, op, changed_at) VALUES
        ('${id(3)}', NULL, 'dealer', 'insert', now() - interval '30 minutes'),
        ('${id(4)}', NULL, 'user', 'insert', now() - interval '30 minutes'),
        ('${id(4)}', 'user', 'dealer', 'update', now() - interval '29 minutes'),
        ('${id(5)}', 'user', 'dealer', 'update', now() - interval '29 minutes'),
        ('${id(3)}', 'dealer', 'admin', 'update', now() - interval '29 minutes')`)
    expect(await roles(db)).toMatchObject({ evaluated: 5, fails: 2 })
    expect((await events(db)).map((x: any) => `${x.detail.old_role}->${x.detail.new_role}`).sort()).toEqual(["dealer->admin", "user->dealer"])
  }, 60_000)

  it("R1: with the default role 'user', an insert of dealer is not a signup", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.app_settings(signup_default_role) VALUES ('user');
      DELETE FROM public.fraud_guard_role_changes;
      INSERT INTO public.fraud_guard_role_changes(user_id, old_role, new_role, op, changed_at) VALUES ('${U}', NULL, 'dealer', 'insert', now() - interval '30 minutes')`)
    expect(await roles(db)).toMatchObject({ evaluated: 1, fails: 1 })
  }, 60_000)

  it("R1: an unrelated audit row, a wrong target role, or a subscription touch does not explain a change; a matching grant_admin does", async () => {
    const db = await fresh()
    const T = "now() - interval '30 minutes'"
    await db.exec(`DELETE FROM public.fraud_guard_role_changes;
      INSERT INTO public.fraud_guard_role_changes(user_id, old_role, new_role, op, changed_at) VALUES
        ('${id(3)}', 'user', 'admin', 'update', ${T}),
        ('${id(4)}', 'user', 'admin', 'update', ${T}),
        ('${id(5)}', 'user', 'admin', 'update', ${T}),
        ('${id(6)}', 'user', 'admin', 'update', ${T}),
        ('${id(7)}', 'user', 'dealer', 'update', ${T});
      INSERT INTO public.admin_audit_log(admin_id, action, target_user_id, new_value, created_at) VALUES
        ('${id(9)}', 'wallet_credit', '${id(3)}', '{"role":"admin"}', ${T}),
        ('${id(9)}', 'user_role_change', '${id(4)}', '{"role":"user"}', ${T}),
        ('${id(9)}', 'grant_admin', '${id(6)}', '{"role":"admin"}', ${T});
      INSERT INTO public.user_subscriptions(user_id, status, end_date, created_at, updated_at) VALUES
        ('${id(5)}', 'active', now() + interval '9 days', ${T}, ${T}),
        ('${id(7)}', 'cancelled', now() - interval '1 day', ${T}, ${T})`)
    expect(await roles(db)).toMatchObject({ evaluated: 5, fails: 4 })
    const who = (await db.query(`select c.user_id::text u from public.fraud_guard_role_changes c join public.fraud_guard_events e on e.subject_id = c.id::text order by 1`)).rows.map((r: any) => r.u)
    expect(who).toEqual([id(3), id(4), id(5), id(7)])
  }, 60_000)

  it("R1: a signup as user or sub_agent is clean, an old dealer demotion with a still-active subscription is not", async () => {
    const db = await fresh()
    await db.exec(`DELETE FROM public.fraud_guard_role_changes;
      INSERT INTO public.fraud_guard_role_changes(user_id, old_role, new_role, op, changed_at) VALUES
        ('${id(3)}', NULL, 'user', 'insert', now() - interval '30 minutes'),
        ('${id(4)}', NULL, 'sub_agent', 'insert', now() - interval '30 minutes'),
        ('${id(5)}', 'dealer', 'user', 'update', now() - interval '30 minutes');
      INSERT INTO public.user_subscriptions(user_id, status, end_date, created_at, updated_at)
        VALUES ('${id(5)}', 'active', now() + interval '10 days', now() - interval '20 days', now() - interval '20 days')`)
    expect(await roles(db)).toMatchObject({ evaluated: 3, fails: 1 })
    expect((await events(db))[0].detail).toMatchObject({ old_role: "dealer", new_role: "user" })
  }, 60_000)

  it("R1: a failing role change opens a shadow case; the role log keeps working after the rules are applied", async () => {
    const db = await fresh()
    await db.exec(`UPDATE public.users SET role = 'dealer' WHERE id = '${U}'; UPDATE public.fraud_guard_role_changes SET changed_at = now() - interval '30 minutes'`)
    await roles(db)
    const c = (await db.query("select subject_type, status from public.fraud_cases")).rows
    expect(c).toEqual([{ subject_type: "fraud_guard_role_changes", status: "shadow" }])
  }, 60_000)
})
