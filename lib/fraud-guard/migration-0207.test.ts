// migrations/0207_fraud_guard_core.sql and its self-test, run in PGlite (WASM Postgres). Nothing here touches a real database.
import { describe, it, expect } from "vitest"
import { readFileSync } from "fs"
import { join } from "path"
import { buildRunString, code } from "../ai-console/migration-0189-run"

const read = (f: string) => readFileSync(join(process.cwd(), "migrations", f), "utf8").replace(/\r\n/g, "\n")
const FILE = "0207_fraud_guard_core.sql"
const SELFTEST_FILE = "0207_fraud_guard_core.selftest.sql"
const migration = () => read(FILE)
const TABLES = ["fraud_guard_settings", "fraud_guard_events", "fraud_guard_runs", "fraud_cases", "fraud_guard_role_changes", "payment_disputes", "fraud_guard_cursors"]

describe("0207 migration text", () => {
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
    expect(code(run).trimEnd()).toMatch(/RAISE EXCEPTION 'SELFTEST_OK 0207[^']*';\s*END\s*\$selftest\$;$/)
  })

  it("locks every new table down to the service role", () => {
    const c = code(migration())
    for (const t of TABLES) {
      expect(c).toMatch(new RegExp(`ALTER TABLE public\.${t} ENABLE ROW LEVEL SECURITY`, "i"))
      expect(c).toMatch(new RegExp(`REVOKE ALL ON TABLE public\.${t} FROM PUBLIC, anon, authenticated`, "i"))
      expect(c).toMatch(new RegExp(`GRANT ALL ON TABLE public\.${t} TO service_role`, "i"))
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
  CREATE TABLE public.users(id uuid PRIMARY KEY, role text);
  CREATE TABLE public.wallet_payments(id uuid, reference text);
  CREATE TABLE public.orders(id uuid);
  INSERT INTO public.users(id, role) VALUES ('00000000-0000-4000-8000-000000000001', 'user');`
async function fresh(): Promise<any> {
  const db = new PGliteCtor()
  await db.exec(ROLES)
  await db.exec(STUBS)
  return db
}
const U1 = "00000000-0000-4000-8000-000000000001"

describe.skipIf(!PGliteCtor)("0207 in PGlite", () => {
  it("the self-rolling-back run string reports SELFTEST_OK and leaves no table behind", async () => {
    const db = await fresh()
    await expect(db.exec(buildRunString(migration(), read(SELFTEST_FILE)))).rejects.toThrow(/^SELFTEST_OK 0207/)
    await db.exec("ROLLBACK")
    const r = await db.query("select to_regclass('public.fraud_guard_events') as t")
    expect(r.rows[0].t).toBeNull()
  }, 60_000)

  it("applies twice; fraud_guard_record is idempotent and opens one red shadow case", async () => {
    const db = await fresh()
    await db.exec(migration())
    await db.exec(migration())
    await db.exec(`SELECT public.fraud_guard_record('H1','orders','o1',null,'fail','no payment found','{}')`)
    await db.exec(`SELECT public.fraud_guard_record('H1','orders','o1',null,'fail','no payment found','{}')`)
    const e = await db.query("select count(*)::int n from public.fraud_guard_events")
    expect(e.rows[0].n).toBe(1)
    const c = await db.query("select colour, status, jsonb_array_length(signals) n from public.fraud_cases")
    expect(c.rows).toHaveLength(1)
    expect(c.rows[0]).toMatchObject({ colour: "red", status: "shadow", n: 1 })
    const s = await db.query("select count(*)::int n from public.fraud_guard_settings")
    expect(s.rows[0].n).toBe(1)
  }, 60_000)

  it("seeds scan_enabled false (and defaults it false), digest_enabled stays true", async () => {
    const db = await fresh()
    await db.exec(migration())
    const s = await db.query("select scan_enabled, digest_enabled from public.fraud_guard_settings")
    expect(s.rows[0]).toMatchObject({ scan_enabled: false, digest_enabled: true })
    const d = await db.query(
      "select column_default from information_schema.columns where table_name='fraud_guard_settings' and column_name='scan_enabled'"
    )
    expect(d.rows[0].column_default).toBe("false")
  }, 60_000)

  it("creates the two event indexes and the cursor table (service role only)", async () => {
    const db = await fresh()
    await db.exec(migration())
    await db.exec(migration())
    const ix = await db.query("select indexname, indexdef from pg_indexes where tablename='fraud_guard_events'")
    const subj = ix.rows.find((r: any) => r.indexname === "fraud_guard_events_subject_fail_idx")
    expect(subj.indexdef).toMatch(/\(subject_table, subject_id\)/)
    expect(subj.indexdef).toMatch(/WHERE \(?verdict = 'fail'/)
    expect(ix.rows.some((r: any) => r.indexname === "fraud_guard_events_last_seen_idx")).toBe(true)
    await db.exec(`INSERT INTO public.fraud_guard_cursors(source, after_ts, after_id) VALUES ('orders', now(), 'x')`)
    const t = await db.query("select updated_at from public.fraud_guard_cursors where source='orders'")
    expect(t.rows[0].updated_at).toBeTruthy()
    const priv = await db.query(
      "select has_table_privilege('anon','public.fraud_guard_cursors','SELECT') a, has_table_privilege('authenticated','public.fraud_guard_cursors','SELECT') b, has_table_privilege('service_role','public.fraud_guard_cursors','SELECT') c"
    )
    expect(priv.rows[0]).toEqual({ a: false, b: false, c: true })
  }, 60_000)

  it("refuses an invalid verdict with 23514", async () => {
    const db = await fresh()
    await db.exec(migration())
    let c = ""
    try {
      await db.exec(`INSERT INTO public.fraud_guard_events(rule,subject_table,subject_id,verdict,reason) VALUES ('H1','orders','o2','pass','x')`)
    } catch (e: any) { c = e.code }
    expect(c).toBe("23514")
  }, 60_000)

  it("role trigger logs a change, and is fail-open when its table is gone", async () => {
    const db = await fresh()
    await db.exec(migration())
    await db.exec(`UPDATE public.users SET role='admin' WHERE id='${U1}'`)
    const r = await db.query("select old_role, new_role, op from public.fraud_guard_role_changes")
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0]).toMatchObject({ old_role: "user", new_role: "admin", op: "update" })
    await db.exec("DROP TABLE public.fraud_guard_role_changes")
    await db.exec(`UPDATE public.users SET role='dealer' WHERE id='${U1}'`)
    const u = await db.query(`select role from public.users where id='${U1}'`)
    expect(u.rows[0].role).toBe("dealer")
  }, 60_000)

  it("logs the writing role (not the definer) and the insert path", async () => {
    const db = await fresh()
    await db.exec(migration())
    await db.exec(`SET ROLE service_role; UPDATE public.users SET role='admin' WHERE id='${U1}'; RESET ROLE;`)
    const r = await db.query("select db_user from public.fraud_guard_role_changes where op='update'")
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0].db_user).toBe("service_role")
    await db.exec(`INSERT INTO public.users(id, role) VALUES ('00000000-0000-4000-8000-000000000002', 'user')`)
    const i = await db.query("select old_role, new_role from public.fraud_guard_role_changes where op='insert'")
    expect(i.rows).toHaveLength(1)
    expect(i.rows[0]).toMatchObject({ old_role: null, new_role: "user" })
  }, 60_000)
})
