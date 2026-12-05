// migrations/0211_fraud_guard_bots_payment_link.sql and its self-test, run in PGlite (WASM Postgres). Nothing here touches a real database.
// 0211 teaches the hubtel_data_orders evaluator the Hubtel USSD bot payment trace (hubtel_transactions), found missing on prod at release.
import { describe, it, expect } from "vitest"
import { readFileSync } from "fs"
import { join } from "path"
import { buildRunString, code } from "../ai-console/migration-0189-run"

const read = (f: string) => readFileSync(join(process.cwd(), "migrations", f), "utf8").replace(/\r\n/g, "\n")
const FILE = "0211_fraud_guard_bots_payment_link.sql"
const SELFTEST_FILE = "0211_fraud_guard_bots_payment_link.selftest.sql"
const migration = () => read(FILE)

describe("0211 migration text", () => {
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
    expect(code(run).trimEnd()).toMatch(/RAISE EXCEPTION 'SELFTEST_OK 0211';\s*END\s*\$selftest\$;$/)
  })

  it("keeps the evaluator SECURITY DEFINER with a pinned search_path and service-role-only execute", () => {
    const c = code(migration())
    expect(c).toContain("SECURITY DEFINER SET search_path = public")
    expect(c).toContain("REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_hubtel_data_orders(timestamptz, text, int) FROM PUBLIC, anon, authenticated")
    expect(c).toContain("GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_hubtel_data_orders(timestamptz, text, int) TO service_role")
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
const STUBS = `
  CREATE TABLE public.users(id uuid PRIMARY KEY, role text, is_suspended boolean DEFAULT false, pricing_mode text NOT NULL DEFAULT 'role');
  CREATE TABLE public.packages(id uuid PRIMARY KEY, price numeric, dealer_price numeric);
  CREATE TABLE public.role_package_prices(role_id uuid, package_id uuid, price numeric);
  CREATE TABLE public.user_package_prices(user_id uuid, package_id uuid, price numeric);
  CREATE TABLE public.transactions(user_id uuid, type text, source text, reference_id text, amount numeric, created_at timestamptz DEFAULT now());
  CREATE TABLE public.wallet_payments(id uuid DEFAULT gen_random_uuid(), reference text, order_id uuid, status text, amount numeric);
  CREATE TABLE public.payment_attempts(id uuid DEFAULT gen_random_uuid(), reference text, order_id uuid, status text, payment_type text);
  CREATE TABLE public.hubtel_transactions(order_table text, order_id uuid, hubtel_order_id text, paid_at timestamptz, amount_paid numeric);
  CREATE TABLE public.hubtel_wallet_payments(order_table text, order_id uuid, user_id uuid, state text DEFAULT 'debited');
  CREATE TABLE public.user_shops(id uuid PRIMARY KEY, user_id uuid);
  CREATE TABLE public.leaderboard_deliveries(order_table text, order_id text);
  CREATE TABLE public.orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, price numeric, package_id uuid, status text, created_at timestamptz);
  CREATE TABLE public.shop_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), shop_id uuid, total_price numeric, package_id uuid, order_status text, payment_status text, created_at timestamp);
  CREATE TABLE public.api_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, price numeric, package_id uuid, status text, created_at timestamptz);
  CREATE TABLE public.ussd_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), amount numeric, package_id uuid, paystack_reference text, shop_owner_id uuid, order_status text, payment_status text, created_at timestamptz);
  CREATE TABLE public.ussd_shop_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), amount numeric, package_id uuid, paystack_reference text, order_status text, payment_status text, created_at timestamptz);
  CREATE TABLE public.hubtel_data_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, reference_code text, special_group_id uuid, payment_reference text,
    amount numeric, paid_amount numeric, cashback_amount numeric, status text, payment_status text, channel text, created_at timestamptz);
  CREATE FUNCTION public.lb_ts(ts timestamp) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$ SELECT ts AT TIME ZONE 'UTC' $$;
  CREATE FUNCTION public.lb_ts(ts timestamptz) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$ SELECT ts $$;
  CREATE FUNCTION public.role_price_for(p_role text, p_package uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN p_role = 'dealer' THEN p.dealer_price ELSE p.price END FROM public.packages p WHERE p.id = p_package $$;`

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const iso = (minsAgo: number) => new Date(Date.now() - minsAgo * 60_000).toISOString()

async function fresh(): Promise<any> {
  const db = new PGliteCtor()
  await db.exec(ROLES)
  await db.exec(STUBS)
  await db.exec(read("0207_fraud_guard_core.sql"))
  await db.exec(read("0208_fraud_guard_rules_data.sql"))
  await db.exec(migration())
  return db
}
const events = async (db: any) =>
  (await db.query("select rule, subject_id, verdict, reason from public.fraud_guard_events order by id")).rows
const evalData = async (db: any) =>
  (await db.query(`select public.fraud_guard_eval_hubtel_data_orders(null::timestamptz, null::text, 300) as r`)).rows[0].r

// A paid bot row: no user, no wallet debit, Hubtel USSD money only.
const bot = (n: number, ref: string, group: string | null, mins: number) =>
  `('${id(n)}', NULL, 'SB-${n}', ${group ? `'${group}'` : "NULL"}, '${ref}', 3.0, 3.0, 'completed', 'paid', 'bots', '${iso(mins)}')`
const COLS = "id, user_id, reference_code, special_group_id, payment_reference, amount, paid_amount, status, payment_status, channel, created_at"

describe.skipIf(!PGliteCtor)("0211 in PGlite", () => {
  it("the self-rolling-back run string reports SELFTEST_OK", async () => {
    const db = new PGliteCtor()
    await db.exec(ROLES)
    await db.exec(STUBS)
    await db.exec(read("0207_fraud_guard_core.sql"))
    await db.exec(read("0208_fraud_guard_rules_data.sql"))
    await expect(db.exec(buildRunString(migration(), read(SELFTEST_FILE)))).rejects.toThrow(/^SELFTEST_OK 0211/)
  }, 60_000)

  it("a single bot order paid through Hubtel (hubtel_transactions.order_id) is clean", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.hubtel_data_orders(${COLS}) VALUES ${bot(1, "HID-1", null, 60)};
      INSERT INTO public.hubtel_transactions(order_table, order_id, hubtel_order_id, paid_at, amount_paid) VALUES ('hubtel_data_orders', '${id(1)}', 'HID-1', now(), 3.0);`)
    expect(await evalData(db)).toMatchObject({ evaluated: 1, fails: 0 })
    expect(await events(db)).toHaveLength(0)
  }, 60_000)

  it("every child of a Special group is clean when one sibling carries the paid Hubtel row with the shared hubtel_order_id", async () => {
    const db = await fresh()
    const g = id(50)
    await db.exec(`
      INSERT INTO public.hubtel_data_orders(${COLS}) VALUES ${bot(11, "HID-G", g, 60)}, ${bot(12, "HID-G", g, 59)}, ${bot(13, "HID-G", g, 58)};
      INSERT INTO public.hubtel_transactions(order_table, order_id, hubtel_order_id, paid_at, amount_paid) VALUES ('hubtel_data_orders', '${id(11)}', 'HID-G', now(), 9.0);`)
    expect(await evalData(db)).toMatchObject({ evaluated: 3, fails: 0 })
  }, 60_000)

  it("a shared hubtel_order_id whose paid row belongs to ANOTHER group does not count (H1 fail)", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.hubtel_data_orders(${COLS}) VALUES ${bot(21, "HID-X", id(60), 60)}, ${bot(22, "HID-X", id(61), 59)};
      INSERT INTO public.hubtel_transactions(order_table, order_id, hubtel_order_id, paid_at, amount_paid) VALUES ('hubtel_data_orders', '${id(21)}', 'HID-X', now(), 3.0);`)
    expect(await evalData(db)).toMatchObject({ evaluated: 2, fails: 1 })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H1", subject_id: id(22), verdict: "fail", reason: "no payment found" })
  }, 60_000)

  it("an unpaid Hubtel row (paid_at NULL) or a row for another table proves nothing", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.hubtel_data_orders(${COLS}) VALUES ${bot(31, "HID-31", null, 60)}, ${bot(32, "HID-32", null, 59)};
      INSERT INTO public.hubtel_transactions(order_table, order_id, hubtel_order_id, paid_at, amount_paid) VALUES
        ('hubtel_data_orders', '${id(31)}', 'HID-31', NULL, 3.0),
        ('ussd_orders', '${id(32)}', 'HID-32', now(), 3.0);`)
    expect(await evalData(db)).toMatchObject({ evaluated: 2, fails: 2 })
  }, 60_000)

  it("a stale H1 fail from before 0211 is cleared on the next run", async () => {
    const db = new PGliteCtor()
    await db.exec(ROLES)
    await db.exec(STUBS)
    await db.exec(read("0207_fraud_guard_core.sql"))
    await db.exec(read("0208_fraud_guard_rules_data.sql"))
    await db.exec(`
      INSERT INTO public.hubtel_data_orders(${COLS}) VALUES ${bot(41, "HID-41", null, 60)};
      INSERT INTO public.hubtel_transactions(order_table, order_id, hubtel_order_id, paid_at, amount_paid) VALUES ('hubtel_data_orders', '${id(41)}', 'HID-41', now(), 3.0);`)
    expect(await evalData(db)).toMatchObject({ fails: 1 })
    await db.exec(migration())
    expect(await evalData(db)).toMatchObject({ fails: 0 })
    expect((await events(db)).filter((x: any) => x.verdict === "fail")).toHaveLength(0)
  }, 60_000)
})
