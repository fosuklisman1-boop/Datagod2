// migrations/0214_fraud_guard_bill_and_wa_shop_links.sql and its self-test, run in PGlite (WASM Postgres). Nothing here touches a real database.
// Two live false positives from the first watch-mode night (2026-12-04):
//   * hubtel_bill_orders paid through Hubtel USSD (bot) carry their proof in hubtel_transactions, which the 0209 rule never read;
//   * ussd_shop_orders from the WhatsApp shop bot (channel 'whatsapp_shop') are confirmed by the signed Paystack webhook but leave no
//     payment_attempts row, so the 0208 rule can only say 'unknown' (no durable gateway trace), not 'fail'.
import { describe, it, expect } from "vitest"
import { readFileSync } from "fs"
import { join } from "path"
import { buildRunString, code } from "../ai-console/migration-0189-run"

const read = (f: string) => readFileSync(join(process.cwd(), "migrations", f), "utf8").replace(/\r\n/g, "\n")
const FILE = "0214_fraud_guard_bill_and_wa_shop_links.sql"
const SELFTEST_FILE = "0214_fraud_guard_bill_and_wa_shop_links.selftest.sql"
const migration = () => read(FILE)
const FNS = ["hubtel_bill_orders", "ussd_shop_orders"]

describe("0214 migration text", () => {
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
    expect(code(run).trimEnd()).toMatch(/RAISE EXCEPTION 'SELFTEST_OK 0214';\s*END\s*\$selftest\$;$/)
  })

  it("keeps both evaluators SECURITY DEFINER with a pinned search_path and service-role-only execute", () => {
    const c = code(migration())
    expect((c.match(/SECURITY DEFINER SET search_path = public/g) ?? []).length).toBe(2)
    for (const s of FNS) {
      expect(c).toContain(`REVOKE EXECUTE ON FUNCTION public.fraud_guard_eval_${s}(timestamptz, text, int) FROM PUBLIC, anon, authenticated`)
      expect(c).toContain(`GRANT EXECUTE ON FUNCTION public.fraud_guard_eval_${s}(timestamptz, text, int) TO service_role`)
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
// plpgsql binds late, so only the tables these two evaluators touch at run time need stubs.
const STUBS = `
  CREATE TABLE public.users(id uuid PRIMARY KEY, role text, is_suspended boolean DEFAULT false, pricing_mode text NOT NULL DEFAULT 'role');
  CREATE TABLE public.packages(id uuid PRIMARY KEY, price numeric, dealer_price numeric);
  CREATE TABLE public.orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz); -- 0207 adds batch_reference here
  CREATE TABLE public.role_package_prices(role_id uuid, package_id uuid, price numeric);
  CREATE TABLE public.transactions(user_id uuid, type text, source text, reference_id text, amount numeric, created_at timestamptz DEFAULT now());
  CREATE TABLE public.wallet_payments(id uuid DEFAULT gen_random_uuid(), reference text, order_id uuid, status text, amount numeric);
  CREATE TABLE public.payment_attempts(id uuid DEFAULT gen_random_uuid(), reference text, order_id uuid, status text, payment_type text);
  CREATE TABLE public.hubtel_payments(reference text, internal_reference text, status text);
  CREATE TABLE public.hubtel_transactions(order_table text, order_id uuid, hubtel_order_id text, paid_at timestamptz, amount_paid numeric);
  CREATE TABLE public.ussd_shop_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), amount numeric, package_id uuid, paystack_reference text,
    order_status text, payment_status text, channel text, created_at timestamptz);
  CREATE TABLE public.hubtel_bill_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, reference_code text, payment_reference text,
    amount numeric, paid_amount numeric, cashback_amount numeric, status text, payment_status text, channel text, created_at timestamptz);
  CREATE FUNCTION public.lb_ts(ts timestamp) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$ SELECT ts AT TIME ZONE 'UTC' $$;
  CREATE FUNCTION public.lb_ts(ts timestamptz) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$ SELECT ts $$;
  CREATE FUNCTION public.role_price_for(p_role text, p_package uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN p_role = 'dealer' THEN p.dealer_price ELSE p.price END FROM public.packages p WHERE p.id = p_package $$;`

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const iso = (minsAgo: number) => new Date(Date.now() - minsAgo * 60_000).toISOString()

async function base(): Promise<any> {
  const db = new PGliteCtor()
  await db.exec(ROLES)
  await db.exec(STUBS)
  await db.exec(read("0207_fraud_guard_core.sql"))
  await db.exec(read("0208_fraud_guard_rules_data.sql"))
  await db.exec(read("0209_fraud_guard_rules_products.sql"))
  return db
}
async function fresh(): Promise<any> {
  const db = await base()
  await db.exec(migration())
  return db
}
const events = async (db: any) =>
  (await db.query("select rule, subject_table, subject_id, verdict, reason from public.fraud_guard_events order by id")).rows
const evalSrc = async (db: any, src: string) =>
  (await db.query(`select public.fraud_guard_eval_${src}(null::timestamptz, null::text, 300) as r`)).rows[0].r

const BILL_COLS = "id, user_id, reference_code, payment_reference, amount, paid_amount, status, payment_status, channel, created_at"
const SHOP_COLS = "id, amount, paystack_reference, order_status, payment_status, channel, created_at"

describe.skipIf(!PGliteCtor)("0214 in PGlite", () => {
  it("the self-rolling-back run string reports SELFTEST_OK", async () => {
    const db = await base()
    await expect(db.exec(buildRunString(migration(), read(SELFTEST_FILE)))).rejects.toThrow(/^SELFTEST_OK 0214/)
  }, 60_000)

  it("bill: a bot bill paid through Hubtel (own paid hubtel_transactions row) is clean", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.hubtel_bill_orders(${BILL_COLS}) VALUES ('${id(1)}', NULL, 'BILL-1', 'HID-1', 30.0, 30.0, 'completed', 'paid', 'bots', '${iso(60)}');
      INSERT INTO public.hubtel_transactions(order_table, order_id, hubtel_order_id, paid_at, amount_paid) VALUES ('hubtel_bill_orders', '${id(1)}', 'HID-1', now(), 29.9);`)
    expect(await evalSrc(db, "hubtel_bill_orders")).toMatchObject({ evaluated: 1, fails: 0 })
    expect(await events(db)).toHaveLength(0)
  }, 60_000)

  it("bill: an unpaid Hubtel row, or a paid row for another table, is still an H1 fail", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.hubtel_bill_orders(${BILL_COLS}) VALUES
        ('${id(2)}', NULL, 'BILL-2', 'HID-2', 30.0, 30.0, 'completed', 'paid', 'bots', '${iso(60)}'),
        ('${id(3)}', NULL, 'BILL-3', 'HID-3', 30.0, 30.0, 'completed', 'paid', 'bots', '${iso(59)}');
      INSERT INTO public.hubtel_transactions(order_table, order_id, hubtel_order_id, paid_at, amount_paid) VALUES
        ('hubtel_bill_orders', '${id(2)}', 'HID-2', NULL, 0),
        ('ussd_orders', '${id(3)}', 'HID-3', now(), 30.0);`)
    expect(await evalSrc(db, "hubtel_bill_orders")).toMatchObject({ evaluated: 2, fails: 2 })
  }, 60_000)

  it("ussd_shop: a WhatsApp-shop order with a Paystack reference and no trace is 'unknown', not a fail (no case)", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.ussd_shop_orders(${SHOP_COLS}) VALUES ('${id(11)}', 10.51, 'PS-REF-11', 'completed', 'completed', 'whatsapp_shop', '${iso(60)}');`)
    expect(await evalSrc(db, "ussd_shop_orders")).toMatchObject({ evaluated: 1, fails: 0 })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H1", subject_id: id(11), verdict: "unknown", reason: "no durable gateway trace" })
    expect((await db.query("select count(*)::int n from public.fraud_cases")).rows[0].n).toBe(0)
  }, 60_000)

  it("ussd_shop: a WhatsApp-shop order with NO Paystack reference, or a plain USSD-shop order with no trace, still fails", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.ussd_shop_orders(${SHOP_COLS}) VALUES
        ('${id(12)}', 9.89, NULL, 'completed', 'completed', 'whatsapp_shop', '${iso(60)}'),
        ('${id(13)}', 9.89, 'PS-REF-13', 'completed', 'completed', 'ussd_shop', '${iso(59)}');`)
    expect(await evalSrc(db, "ussd_shop_orders")).toMatchObject({ evaluated: 2, fails: 2 })
  }, 60_000)

  it("ussd_shop: a USSD-shop order with its paid Hubtel row stays clean (unchanged behaviour)", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.ussd_shop_orders(${SHOP_COLS}) VALUES ('${id(14)}', 5.0, NULL, 'completed', 'completed', 'ussd_shop', '${iso(60)}');
      INSERT INTO public.hubtel_transactions(order_table, order_id, paid_at, amount_paid) VALUES ('ussd_shop_orders', '${id(14)}', now(), 5.0);`)
    expect(await evalSrc(db, "ussd_shop_orders")).toMatchObject({ evaluated: 1, fails: 0 })
    expect(await events(db)).toHaveLength(0)
  }, 60_000)

  it("stale fails from before 0214 are replaced on the next run (bill cleared, WhatsApp shop downgraded to unknown, case closed)", async () => {
    const db = await base()
    await db.exec(`
      INSERT INTO public.hubtel_bill_orders(${BILL_COLS}) VALUES ('${id(21)}', NULL, 'BILL-21', 'HID-21', 30.0, 30.0, 'completed', 'paid', 'bots', '${iso(60)}');
      INSERT INTO public.hubtel_transactions(order_table, order_id, hubtel_order_id, paid_at, amount_paid) VALUES ('hubtel_bill_orders', '${id(21)}', 'HID-21', now(), 29.9);
      INSERT INTO public.ussd_shop_orders(${SHOP_COLS}) VALUES ('${id(22)}', 10.51, 'PS-REF-22', 'completed', 'completed', 'whatsapp_shop', '${iso(60)}');`)
    expect(await evalSrc(db, "hubtel_bill_orders")).toMatchObject({ fails: 1 })
    expect(await evalSrc(db, "ussd_shop_orders")).toMatchObject({ fails: 1 })
    await db.exec(migration())
    expect(await evalSrc(db, "hubtel_bill_orders")).toMatchObject({ fails: 0 })
    expect(await evalSrc(db, "ussd_shop_orders")).toMatchObject({ fails: 0 })
    const after = await events(db)
    expect(after.filter((x: any) => x.verdict === "fail")).toHaveLength(0)
    expect(after).toContainEqual(expect.objectContaining({ subject_id: id(22), rule: "H1", verdict: "unknown", reason: "no durable gateway trace" }))
    expect((await db.query("select count(*)::int n from public.fraud_cases where status = 'cleared'")).rows[0].n).toBe(2)
    expect((await db.query("select count(*)::int n from public.fraud_cases where status <> 'cleared'")).rows[0].n).toBe(0)
  }, 60_000)

  it("ussd_shop: a WhatsApp-shop order WITH a real trace stays clean, and a WhatsApp-shop zero price still fails H5", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.ussd_shop_orders(${SHOP_COLS}) VALUES
        ('${id(31)}', 10.0, 'PS-REF-31', 'completed', 'completed', 'whatsapp_shop', '${iso(60)}'),
        ('${id(32)}', 0, 'PS-REF-32', 'completed', 'completed', 'whatsapp_shop', '${iso(59)}');
      INSERT INTO public.payment_attempts(reference, status, payment_type) VALUES ('PS-REF-31', 'completed', 'ussd_shop');`)
    expect(await evalSrc(db, "ussd_shop_orders")).toMatchObject({ evaluated: 2, fails: 1 })
    const e = await events(db)
    expect(e.find((x: any) => x.subject_id === id(31))).toBeUndefined()
    expect(e.find((x: any) => x.subject_id === id(32))).toMatchObject({ rule: "H5", verdict: "fail" })
  }, 60_000)
})
