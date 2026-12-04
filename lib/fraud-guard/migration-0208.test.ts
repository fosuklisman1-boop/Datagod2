// migrations/0208_fraud_guard_rules_data.sql and its self-test, run in PGlite (WASM Postgres). Nothing here touches a real database.
import { describe, it, expect } from "vitest"
import { readFileSync } from "fs"
import { join } from "path"
import { buildRunString, code } from "../ai-console/migration-0189-run"

const read = (f: string) => readFileSync(join(process.cwd(), "migrations", f), "utf8").replace(/\r\n/g, "\n")
const FILE = "0208_fraud_guard_rules_data.sql"
const SELFTEST_FILE = "0208_fraud_guard_rules_data.selftest.sql"
const migration = () => read(FILE)
const SOURCES = ["orders", "shop_orders", "api_orders", "ussd_orders", "ussd_shop_orders", "hubtel_data_orders"]

describe("0208 migration text", () => {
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
    expect(code(run).trimEnd()).toMatch(/RAISE EXCEPTION 'SELFTEST_OK 0208';\s*END\s*\$selftest\$;$/)
  })

  it("is SECURITY DEFINER with a pinned search_path and service-role-only grants for every function", () => {
    const c = code(migration())
    for (const s of SOURCES) {
      expect(c).toMatch(new RegExp(`REVOKE EXECUTE ON FUNCTION public\\.fraud_guard_eval_${s}\\(timestamptz, text, int\\) FROM PUBLIC, anon, authenticated`))
      expect(c).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.fraud_guard_eval_${s}\\(timestamptz, text, int\\) TO service_role`))
    }
    // min_tier, floor_for, close_case, clear, settle + the six evaluators
    expect((c.match(/SECURITY DEFINER SET search_path = public/g) ?? []).length).toBe(11)
    for (const sig of ["fraud_guard_clear(text, text, text, boolean)", "fraud_guard_settle(text, text, uuid, jsonb, jsonb, jsonb, jsonb)", "fraud_guard_close_case(text, text)", "fraud_guard_v(text, text, jsonb)"]) {
      expect(c).toContain(`REVOKE EXECUTE ON FUNCTION public.${sig} FROM PUBLIC, anon, authenticated`)
      expect(c).toContain(`GRANT EXECUTE ON FUNCTION public.${sig} TO service_role`)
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
const STUBS = `
  CREATE TABLE public.users(id uuid PRIMARY KEY, role text, is_suspended boolean DEFAULT false, pricing_mode text NOT NULL DEFAULT 'role');
  CREATE TABLE public.packages(id uuid PRIMARY KEY, price numeric, dealer_price numeric);
  CREATE TABLE public.role_package_prices(role_id uuid, package_id uuid, price numeric);
  CREATE TABLE public.user_package_prices(user_id uuid, package_id uuid, price numeric);
  CREATE TABLE public.transactions(user_id uuid, type text, source text, reference_id text, amount numeric, created_at timestamptz DEFAULT now());
  CREATE TABLE public.wallet_payments(id uuid DEFAULT gen_random_uuid(), reference text, order_id uuid, status text, amount numeric);
  CREATE TABLE public.payment_attempts(id uuid DEFAULT gen_random_uuid(), reference text, order_id uuid, status text, payment_type text);
  CREATE TABLE public.hubtel_transactions(order_table text, order_id uuid, paid_at timestamptz, amount_paid numeric);
  CREATE TABLE public.hubtel_wallet_payments(order_table text, order_id uuid, user_id uuid, state text DEFAULT 'debited');
  CREATE TABLE public.user_shops(id uuid PRIMARY KEY, user_id uuid);
  CREATE TABLE public.leaderboard_deliveries(order_table text, order_id text);
  CREATE TABLE public.orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, price numeric, package_id uuid, status text, created_at timestamptz);
  CREATE TABLE public.shop_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), shop_id uuid, total_price numeric, package_id uuid, order_status text, payment_status text, created_at timestamp);
  CREATE TABLE public.api_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, price numeric, package_id uuid, status text, created_at timestamptz);
  CREATE TABLE public.ussd_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), amount numeric, package_id uuid, paystack_reference text, shop_owner_id uuid, order_status text, payment_status text, created_at timestamptz);
  CREATE TABLE public.ussd_shop_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), amount numeric, package_id uuid, paystack_reference text, order_status text, payment_status text, created_at timestamptz);
  CREATE TABLE public.hubtel_data_orders(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, reference_code text, special_group_id uuid, payment_reference text,
    amount numeric, paid_amount numeric, cashback_amount numeric, status text, payment_status text, created_at timestamptz);
  CREATE FUNCTION public.lb_ts(ts timestamp) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$ SELECT ts AT TIME ZONE 'UTC' $$;
  CREATE FUNCTION public.lb_ts(ts timestamptz) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$ SELECT ts $$;
  CREATE FUNCTION public.role_price_for(p_role text, p_package uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN p_role = 'dealer' THEN p.dealer_price ELSE p.price END FROM public.packages p WHERE p.id = p_package $$;`

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const U = id(1) // plain buyer
const D = id(2) // dealer buyer
const PKG = id(100)
const iso = (minsAgo: number) => new Date(Date.now() - minsAgo * 60_000).toISOString()

async function fresh(): Promise<any> {
  const db = new PGliteCtor()
  await db.exec(ROLES)
  await db.exec(STUBS)
  await db.exec(read("0207_fraud_guard_core.sql"))
  await db.exec(migration())
  await db.exec(`
    INSERT INTO public.users(id, role) VALUES ('${U}', 'user'), ('${D}', 'dealer');
    INSERT INTO public.packages(id, price, dealer_price) VALUES ('${PKG}', 5.0, 4.5);`)
  return db
}
const events = async (db: any) =>
  (await db.query("select rule, subject_table, subject_id, verdict, reason, detail from public.fraud_guard_events order by id")).rows
const evalOrders = async (db: any, src = "orders", after: [string | null, string | null] = [null, null], limit = 300) =>
  (await db.query(`select public.fraud_guard_eval_${src}($1::timestamptz, $2::text, $3::int) as r`, [after[0], after[1], limit])).rows[0].r

describe.skipIf(!PGliteCtor)("0208 in PGlite", () => {
  it("the self-rolling-back run string reports SELFTEST_OK and leaves no function behind", async () => {
    const db = new PGliteCtor()
    await db.exec(ROLES)
    await db.exec(STUBS)
    await db.exec(read("0207_fraud_guard_core.sql"))
    await expect(db.exec(buildRunString(migration(), read(SELFTEST_FILE)))).rejects.toThrow(/^SELFTEST_OK 0208/)
    await db.exec("ROLLBACK")
    const r = await db.query("select to_regprocedure('public.fraud_guard_eval_orders(timestamptz,text,int)') as f")
    expect(r.rows[0].f).toBeNull()
  }, 60_000)

  it("applies twice (CREATE OR REPLACE) and returns the documented JSON shape on an empty table", async () => {
    const db = await fresh()
    await db.exec(migration())
    for (const s of SOURCES) {
      const r = await evalOrders(db, s)
      expect(r).toMatchObject({ evaluated: 0, fails: 0, exempt: 0, next_ts: null, next_id: null, done: true })
    }
  }, 60_000)

  it("orders: a matching data_purchase debit leaves no event; no debit is an H1 fail", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES
        ('${id(11)}', '${U}', 5.0, 'completed', '${iso(60)}'),
        ('${id(12)}', '${U}', 5.0, 'completed', '${iso(59)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'data_purchase', '${id(11)}', 5.0);`)
    const r = await evalOrders(db)
    expect(r).toMatchObject({ evaluated: 2, fails: 1, exempt: 0, done: true })
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H1", subject_table: "orders", subject_id: id(12), verdict: "fail", reason: "no payment found" })
  }, 60_000)

  it("Review Focus 1: an order created 1 minute ago is not evaluated", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES ('${id(13)}', '${U}', 5.0, 'completed', '${iso(1)}')`)
    const r = await evalOrders(db)
    expect(r.evaluated).toBe(0)
    expect(await events(db)).toHaveLength(0)
  }, 60_000)

  it("Review Focus 2: legacy bulk rows are paid by one bulk_order debit equal to the sibling sum (17.50), not 17.49", async () => {
    const db = await fresh()
    const T = iso(120)
    const rows = `
      INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES
        ('${id(21)}', '${U}', 4.5, 'completed', '${T}'), ('${id(22)}', '${U}', 4.5, 'completed', '${T}'), ('${id(23)}', '${U}', 8.5, 'completed', '${T}');`
    await db.exec(rows)
    await db.exec(`INSERT INTO public.transactions(user_id, type, source, reference_id, amount, created_at)
      VALUES ('${U}', 'debit', 'bulk_order', 'BULK-1', 17.50, '${new Date(Date.parse(T) + 40_000).toISOString()}')`)
    const ok = await evalOrders(db)
    expect(ok).toMatchObject({ evaluated: 3, fails: 0 })
    expect(await events(db)).toHaveLength(0)

    const db2 = await fresh()
    await db2.exec(rows)
    await db2.exec(`INSERT INTO public.transactions(user_id, type, source, reference_id, amount, created_at)
      VALUES ('${U}', 'debit', 'bulk_order', 'BULK-1', 17.49, '${new Date(Date.parse(T) + 40_000).toISOString()}')`)
    const bad = await evalOrders(db2)
    expect(bad).toMatchObject({ evaluated: 3, fails: 3 })
    const e = await events(db2)
    expect(e).toHaveLength(3)
    expect(e.every((x: any) => x.rule === "H1" && x.reason === "no payment found")).toBe(true)
  }, 60_000)

  it("Review Focus 2: two equal-sum debits make the legacy proof ambiguous (fail)", async () => {
    const db = await fresh()
    const T = iso(120)
    await db.exec(`INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES ('${id(24)}', '${U}', 9.0, 'completed', '${T}')`)
    await db.exec(`INSERT INTO public.transactions(user_id, type, source, reference_id, amount, created_at) VALUES
      ('${U}', 'debit', 'bulk_order', 'BULK-1', 9.0, '${T}'), ('${U}', 'debit', 'bulk_order', 'BULK-2', 9.0, '${T}')`)
    expect((await evalOrders(db)).fails).toBe(1)
  }, 60_000)

  it("Review Focus 2: batch_reference matches the bulk_order debit's reference", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.orders(id, user_id, price, status, created_at, batch_reference) VALUES
        ('${id(25)}', '${U}', 4.5, 'completed', '${iso(90)}', 'BULK-1'), ('${id(26)}', '${U}', 8.5, 'completed', '${iso(80)}', 'BULK-1');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'bulk_order', 'BULK-1', 13.0);`)
    expect(await evalOrders(db)).toMatchObject({ evaluated: 2, fails: 0 })
    expect(await events(db)).toHaveLength(0)
    await db.exec(`UPDATE public.orders SET batch_reference = 'BULK-9' WHERE id = '${id(26)}'`)
    const r = await evalOrders(db)
    expect(r.fails).toBe(1)
    expect((await events(db))[0]).toMatchObject({ rule: "H1", subject_id: id(26), verdict: "fail" })
  }, 60_000)

  it("Review Focus 3: a price-0 prize order is exempt 'prize'; a price-0 unlinked order is an H5 fail", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES
        ('${id(31)}', '${U}', 0, 'completed', '${iso(60)}'), ('${id(32)}', '${U}', 0, 'completed', '${iso(59)}');
      INSERT INTO public.leaderboard_deliveries(order_table, order_id) VALUES ('orders', '${id(31)}');`)
    const r = await evalOrders(db)
    expect(r).toMatchObject({ evaluated: 2, fails: 1, exempt: 1 })
    const e = await events(db)
    expect(e.find((x: any) => x.subject_id === id(31))).toMatchObject({ verdict: "exempt", reason: "prize" })
    expect(e.find((x: any) => x.subject_id === id(32))).toMatchObject({ rule: "H5", verdict: "fail", reason: "zero price" })
  }, 60_000)

  it("H2: a dealer paying 4.0 when the role price is 4.5 fails with {paid, floor}; paying 4.5 is clean", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.orders(id, user_id, price, package_id, status, created_at) VALUES
        ('${id(41)}', '${D}', 4.0, '${PKG}', 'completed', '${iso(60)}'), ('${id(42)}', '${D}', 4.5, '${PKG}', 'completed', '${iso(59)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES
        ('${D}', 'debit', 'data_purchase', '${id(41)}', 4.0), ('${D}', 'debit', 'data_purchase', '${id(42)}', 4.5);`)
    await evalOrders(db)
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H2", subject_id: id(41), verdict: "fail", reason: "below admin price" })
    expect(Number(e[0].detail.paid)).toBe(4)
    expect(Number(e[0].detail.floor)).toBe(4.5)
  }, 60_000)

  it("H2: a custom-priced buyer is judged against their user_package_prices row", async () => {
    const db = await fresh()
    await db.exec(`
      UPDATE public.users SET pricing_mode = 'custom' WHERE id = '${U}';
      INSERT INTO public.user_package_prices(user_id, package_id, price) VALUES ('${U}', '${PKG}', 3.9);
      INSERT INTO public.orders(id, user_id, price, package_id, status, created_at) VALUES ('${id(43)}', '${U}', 3.9, '${PKG}', 'completed', '${iso(60)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'data_purchase', '${id(43)}', 3.9);`)
    expect(await evalOrders(db)).toMatchObject({ evaluated: 1, fails: 0 })
    expect(await events(db)).toHaveLength(0)
  }, 60_000)

  it("H4: a suspended buyer fails even when the order is paid", async () => {
    const db = await fresh()
    await db.exec(`
      UPDATE public.users SET is_suspended = true WHERE id = '${U}';
      INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES ('${id(51)}', '${U}', 5.0, 'completed', '${iso(60)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'data_purchase', '${id(51)}', 5.0);`)
    await evalOrders(db)
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H4", verdict: "fail", reason: "suspended buyer" })
  }, 60_000)

  it("hubtel_data_orders: SBR- of a paid original is exempt; SBR- without an original is an H1 fail; cashback floor", async () => {
    const db = await fresh()
    const orig = id(61)
    const sbr = "SBR-" + orig.replace(/-/g, "").toUpperCase()
    await db.exec(`
      INSERT INTO public.hubtel_data_orders(id, user_id, reference_code, amount, status, payment_status, created_at) VALUES
        ('${orig}', '${U}', 'SB-ORIG', 10.0, 'completed', 'paid', '${iso(120)}'),
        ('${id(62)}', '${U}', '${sbr}', 10.0, 'completed', 'paid', '${iso(60)}'),
        ('${id(63)}', '${U}', 'SBR-DEADBEEF', 10.0, 'completed', 'paid', '${iso(59)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'standard_bundle', 'SB-ORIG', 10.0);`)
    const r = await evalOrders(db, "hubtel_data_orders")
    expect(r).toMatchObject({ evaluated: 3, fails: 1, exempt: 1 })
    const e = await events(db)
    expect(e.find((x: any) => x.subject_id === id(62))).toMatchObject({ verdict: "exempt", reason: "admin resend" })
    expect(e.find((x: any) => x.subject_id === id(63))).toMatchObject({ rule: "H1", verdict: "fail" })
    expect(e.find((x: any) => x.subject_id === orig)).toBeUndefined()

    // paid 9.00 with 1.00 cashback is fine; paid 8.00 is below the floor
    const db2 = await fresh()
    await db2.exec(`
      INSERT INTO public.hubtel_data_orders(id, user_id, reference_code, amount, paid_amount, cashback_amount, status, payment_status, created_at) VALUES
        ('${id(64)}', '${U}', 'SB-A', 10.0, 9.0, 1.0, 'completed', 'paid', '${iso(60)}'),
        ('${id(65)}', '${U}', 'SB-B', 10.0, 8.0, 1.0, 'completed', 'paid', '${iso(59)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'standard_bundle', 'SB-A', 9.0), ('${U}', 'debit', 'standard_bundle', 'SB-B', 8.0);`)
    await evalOrders(db2, "hubtel_data_orders")
    const e2 = await events(db2)
    expect(e2).toHaveLength(1)
    expect(e2[0]).toMatchObject({ rule: "H2", subject_id: id(65) })
    expect(Number(e2[0].detail.floor)).toBe(9)
  }, 60_000)

  it("hubtel_data_orders: a Special group is paid by one SPECIAL- debit", async () => {
    const db = await fresh()
    const g = id(70)
    await db.exec(`
      INSERT INTO public.hubtel_data_orders(id, user_id, reference_code, special_group_id, amount, status, payment_status, created_at) VALUES
        ('${id(71)}', '${U}', 'SB-S1', '${g}', 3.0, 'completed', 'paid', '${iso(60)}'), ('${id(72)}', '${U}', 'SB-S2', '${g}', 3.0, 'completed', 'paid', '${iso(59)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'standard_bundle', 'SPECIAL-${g}', 6.0);`)
    expect(await evalOrders(db, "hubtel_data_orders")).toMatchObject({ evaluated: 2, fails: 0 })
  }, 60_000)

  it("ussd_orders: a completed order with a paid hubtel_transactions row is clean; without one it fails; H2 uses the lowest tier", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.ussd_orders(id, amount, package_id, order_status, payment_status, created_at) VALUES
        ('${id(81)}', 5.0, '${PKG}', 'completed', 'completed', '${iso(60)}'),
        ('${id(82)}', 5.0, '${PKG}', 'completed', 'completed', '${iso(59)}'),
        ('${id(83)}', 4.0, '${PKG}', 'completed', 'completed', '${iso(58)}');
      INSERT INTO public.hubtel_transactions(order_table, order_id, paid_at, amount_paid) VALUES
        ('ussd_orders', '${id(81)}', now(), 5.0), ('ussd_orders', '${id(83)}', now(), 4.0);`)
    const r = await evalOrders(db, "ussd_orders")
    expect(r).toMatchObject({ evaluated: 3, fails: 2 })
    const e = await events(db)
    expect(e.find((x: any) => x.subject_id === id(82))).toMatchObject({ rule: "H1", verdict: "fail" })
    const h2 = e.find((x: any) => x.subject_id === id(83))
    expect(h2).toMatchObject({ rule: "H2", verdict: "fail" })
    expect(Number(h2.detail.floor)).toBe(4.5)
  }, 60_000)

  it("shop_orders and ussd_shop_orders and api_orders: evidence paths and the lowest-tier floor", async () => {
    const db = await fresh()
    const SHOP = id(900)
    await db.exec(`
      INSERT INTO public.shop_orders(id, shop_id, total_price, package_id, order_status, payment_status, created_at) VALUES
        ('${id(91)}', '${SHOP}', 6.0, '${PKG}', 'completed', 'completed', now() at time zone 'utc' - interval '1 hour'),
        ('${id(92)}', '${SHOP}', 6.0, '${PKG}', 'completed', 'completed', now() at time zone 'utc' - interval '59 minutes'),
        ('${id(93)}', '${SHOP}', 4.0, '${PKG}', 'completed', 'completed', now() at time zone 'utc' - interval '58 minutes');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'wallet_debit', '${id(91)}', 6.0), ('${U}', 'debit', 'wallet_debit', '${id(93)}', 4.0);
      INSERT INTO public.ussd_shop_orders(id, amount, package_id, paystack_reference, order_status, payment_status, created_at) VALUES
        ('${id(94)}', 6.0, '${PKG}', 'PSK-1', 'completed', 'completed', '${iso(60)}'), ('${id(95)}', 6.0, '${PKG}', 'PSK-2', 'completed', 'completed', '${iso(59)}');
      INSERT INTO public.payment_attempts(reference, status) VALUES ('PSK-1', 'completed');
      INSERT INTO public.api_orders(id, user_id, price, package_id, status, created_at) VALUES ('${id(96)}', '${D}', 4.5, '${PKG}', 'completed', '${iso(60)}');`)
    // shop_orders: 92 unpaid (H1), 93 below the 4.5 tier (H2)
    expect(await evalOrders(db, "shop_orders")).toMatchObject({ evaluated: 3, fails: 2 })
    // ussd_shop_orders: 95 unpaid
    expect(await evalOrders(db, "ussd_shop_orders")).toMatchObject({ evaluated: 2, fails: 1 })
    // api_orders: no api_order debit
    expect(await evalOrders(db, "api_orders")).toMatchObject({ evaluated: 1, fails: 1 })
    const e = await events(db)
    const key = (x: any) => `${x.subject_table}:${x.rule}:${x.subject_id}`
    expect(e.map(key).sort()).toEqual([
      `api_orders:H1:${id(96)}`, `shop_orders:H1:${id(92)}`, `shop_orders:H2:${id(93)}`, `ussd_shop_orders:H1:${id(95)}`,
    ].sort())
  }, 60_000)

  it("Review Focus 5: keyset paging over 7 rows with p_limit 3 evaluates 3 + 3 + 1, once each", async () => {
    const db = await fresh()
    // three rows share one created_at so the id tie-breaker is exercised across a page boundary
    const T = iso(100)
    const vals = [11, 12, 13, 14, 15, 16, 17]
      .map((n, i) => `('${id(n + 200)}', '${U}', 5.0, 'completed', '${i < 3 ? T : iso(90 - i)}')`)
      .join(",")
    await db.exec(`INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES ${vals}`)
    const seen: string[] = []
    let cursor: [string | null, string | null] = [null, null]
    const sizes: number[] = []
    let last: any
    for (let i = 0; i < 3; i++) {
      const before = (await events(db)).length
      last = await evalOrders(db, "orders", cursor, 3)
      sizes.push(last.evaluated)
      const after = await events(db)
      seen.push(...after.slice(before).map((x: any) => x.subject_id))
      cursor = [last.next_ts, last.next_id]
    }
    expect(sizes).toEqual([3, 3, 1])
    expect(last.done).toBe(true)
    expect(new Set(seen).size).toBe(7)
    expect(seen).toHaveLength(7)
  }, 60_000)

  it("fail -> pass: a debit that arrives late clears the event and closes the shadow case", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES ('${id(311)}', '${U}', 5.0, 'completed', '${iso(60)}')`)
    await evalOrders(db)
    expect(await events(db)).toHaveLength(1)
    expect((await db.query("select status from public.fraud_cases where subject_id = $1", [id(311)])).rows[0].status).toBe("shadow")
    await db.exec(`INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'data_purchase', '${id(311)}', 5.0)`)
    await evalOrders(db)
    expect(await events(db)).toHaveLength(0)
    expect((await db.query("select status from public.fraud_cases where subject_id = $1", [id(311)])).rows[0].status).toBe("cleared")
  }, 60_000)

  it("a row that moves to refunded gets its fail cleared on the next evaluation", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES ('${id(312)}', '${U}', 5.0, 'completed', '${iso(60)}')`)
    await evalOrders(db)
    expect(await events(db)).toHaveLength(1)
    await db.exec(`UPDATE public.orders SET status = 'refunded' WHERE id = '${id(312)}'`)
    const r = await evalOrders(db)
    expect(r).toMatchObject({ evaluated: 1, fails: 0 })
    expect(await events(db)).toHaveLength(0)
    expect((await db.query("select status from public.fraud_cases where subject_id = $1", [id(312)])).rows[0].status).toBe("cleared")
  }, 60_000)

  it("a case stays open while another rule still fails on the subject", async () => {
    const db = await fresh()
    await db.exec(`
      UPDATE public.users SET is_suspended = true WHERE id = '${U}';
      INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES ('${id(313)}', '${U}', 5.0, 'completed', '${iso(60)}')`)
    await evalOrders(db) // H1 + H4
    expect(await events(db)).toHaveLength(2)
    await db.exec(`INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'data_purchase', '${id(313)}', 5.0)`)
    await evalOrders(db)
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0].rule).toBe("H4")
    expect((await db.query("select status from public.fraud_cases where subject_id = $1", [id(313)])).rows[0].status).toBe("shadow")
  }, 60_000)

  it("same pass: H1 clears while H4 newly fails, and the case stays shadow", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES ('${id(314)}', '${U}', 5.0, 'completed', '${iso(60)}')`)
    await evalOrders(db) // H1 fail only
    await db.exec(`
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'data_purchase', '${id(314)}', 5.0);
      UPDATE public.users SET is_suspended = true WHERE id = '${U}';`)
    await evalOrders(db)
    const e = await events(db)
    expect(e.map((x: any) => x.rule)).toEqual(["H4"])
    expect((await db.query("select status from public.fraud_cases where subject_id = $1", [id(314)])).rows[0].status).toBe("shadow")
  }, 60_000)

  it("re-fail: fail -> pass (cleared) -> fail reopens the case as shadow", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES ('${id(315)}', '${U}', 5.0, 'completed', '${iso(60)}')`)
    await evalOrders(db)
    await db.exec(`INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'data_purchase', '${id(315)}', 5.0)`)
    await evalOrders(db)
    const q = async () => (await db.query("select status, decision from public.fraud_cases where subject_id = $1", [id(315)])).rows[0]
    expect((await q()).status).toBe("cleared")
    await db.exec(`DELETE FROM public.transactions WHERE reference_id = '${id(315)}'`)
    await evalOrders(db)
    expect(await q()).toMatchObject({ status: "shadow", decision: null })
    expect(await events(db)).toHaveLength(1)
  }, 60_000)

  it("fraud_guard_clear removes fail/unknown but keeps an exempt event", async () => {
    const db = await fresh()
    await db.exec(`
      SELECT public.fraud_guard_record('H1','orders','x1',null,'fail','r','{}');
      SELECT public.fraud_guard_record('H1','orders','x2',null,'exempt','prize','{}');
      SELECT public.fraud_guard_clear('H1','orders','x1');
      SELECT public.fraud_guard_clear('H1','orders','x2');`)
    const e = await events(db)
    expect(e.map((x: any) => x.subject_id)).toEqual(["x2"])
  }, 60_000)

  it("H2 after a role change is 'unknown' (role changed after order), with floor_basis current", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.orders(id, user_id, price, package_id, status, created_at) VALUES ('${id(321)}', '${D}', 4.5, '${PKG}', 'completed', '${iso(120)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${D}', 'debit', 'data_purchase', '${id(321)}', 4.5);
      UPDATE public.users SET role = 'user' WHERE id = '${D}';`)
    await evalOrders(db)
    const e = await events(db)
    expect(e).toHaveLength(1)
    expect(e[0]).toMatchObject({ rule: "H2", verdict: "unknown", reason: "role changed after order" })
    expect(e[0].detail.floor_basis).toBe("current")
    expect((await db.query("select count(*)::int n from public.fraud_cases")).rows[0].n).toBe(0)
  }, 60_000)

  it("p_limit is clamped to 1..1000", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES
      ('${id(331)}', '${U}', 5.0, 'completed', '${iso(60)}'), ('${id(332)}', '${U}', 5.0, 'completed', '${iso(59)}')`)
    const r = await evalOrders(db, "orders", [null, null], 0)
    expect(r.evaluated).toBe(1)
    expect(r.done).toBe(false) // a page of exactly the (clamped) limit is not the last page
  }, 60_000)

  it("SBR- only trusts the exact uppercase-hex shape", async () => {
    const db = await fresh()
    const orig = "abcdef01-0000-4000-8000-000000000341" // has letters, so lower and upper hex differ
    const hex = orig.replace(/-/g, "")
    await db.exec(`
      INSERT INTO public.hubtel_data_orders(id, user_id, reference_code, amount, status, payment_status, created_at) VALUES
        ('${orig}', '${U}', 'SB-O', 10.0, 'completed', 'paid', '${iso(120)}'),
        ('${id(342)}', '${U}', 'SBR-${hex.toUpperCase()}', 10.0, 'completed', 'paid', '${iso(60)}'),
        ('${id(343)}', '${U}', 'SBR-${hex.toUpperCase()}X', 10.0, 'completed', 'paid', '${iso(59)}'),
        ('${id(344)}', '${U}', 'SBR-${hex}', 10.0, 'completed', 'paid', '${iso(58)}');
      INSERT INTO public.transactions(user_id, type, source, reference_id, amount) VALUES ('${U}', 'debit', 'standard_bundle', 'SB-O', 10.0);`)
    await evalOrders(db, "hubtel_data_orders")
    const e = await events(db)
    expect(e.find((x: any) => x.subject_id === id(342))).toMatchObject({ verdict: "exempt" })
    expect(e.find((x: any) => x.subject_id === id(343))).toMatchObject({ rule: "H1", verdict: "fail" })
    expect(e.find((x: any) => x.subject_id === id(344))).toMatchObject({ rule: "H1", verdict: "fail" })
  }, 60_000)

  it("hubtel_wallet_payments counts only debited/fulfilled; needs_review is not payment", async () => {
    const db = await fresh()
    await db.exec(`
      INSERT INTO public.ussd_orders(id, amount, order_status, payment_status, created_at) VALUES
        ('${id(351)}', 5.0, 'completed', 'completed', '${iso(60)}'), ('${id(352)}', 5.0, 'completed', 'completed', '${iso(59)}'),
        ('${id(353)}', 5.0, 'completed', 'completed', '${iso(58)}');
      INSERT INTO public.hubtel_wallet_payments(order_table, order_id, user_id, state) VALUES
        ('ussd_orders', '${id(351)}', '${U}', 'debited'), ('ussd_orders', '${id(352)}', '${U}', 'fulfilled'), ('ussd_orders', '${id(353)}', '${U}', 'needs_review');`)
    await evalOrders(db, "ussd_orders")
    const e = await events(db)
    expect(e.map((x: any) => x.subject_id)).toEqual([id(353)])
  }, 60_000)

  it("re-running the same window upserts instead of duplicating events", async () => {
    const db = await fresh()
    await db.exec(`INSERT INTO public.orders(id, user_id, price, status, created_at) VALUES ('${id(301)}', '${U}', 5.0, 'completed', '${iso(60)}')`)
    await evalOrders(db)
    await evalOrders(db)
    expect(await events(db)).toHaveLength(1)
  }, 60_000)
})
