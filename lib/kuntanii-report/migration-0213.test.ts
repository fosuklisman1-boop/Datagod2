// migrations/0213_kuntanii_report_requests.sql and its self-test, run in PGlite (WASM Postgres). Nothing here touches a real database.
import { describe, it, expect } from "vitest"
import { readFileSync } from "fs"
import { join } from "path"
import { buildRunString, code } from "../ai-console/migration-0189-run"

const read = (f: string) => readFileSync(join(process.cwd(), "migrations", f), "utf8").replace(/\r\n/g, "\n")
const FILE = "0213_kuntanii_report_requests.sql"
const SELFTEST_FILE = "0213_kuntanii_report_requests.selftest.sql"
const migration = () => read(FILE)

describe("0213 migration text", () => {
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
    expect(code(run).trimEnd()).toMatch(/RAISE EXCEPTION 'SELFTEST_OK 0213[^']*';\s*END\s*\$selftest\$;$/)
  })

  it("locks the table down to the service role", () => {
    const c = code(migration())
    expect(c).toMatch(/ENABLE ROW LEVEL SECURITY/i)
    expect(c).toMatch(/REVOKE ALL ON TABLE public\.kuntanii_report_requests FROM PUBLIC, anon, authenticated/i)
    expect(c).toMatch(/GRANT ALL ON TABLE public\.kuntanii_report_requests TO service_role/i)
  })
})

async function loadPGlite(): Promise<any> {
  try {
    const name = "@electric-sql/pglite" // a variable: nothing may resolve this at transform time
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
// Minimal stand-in for the real shop_orders table so the foreign key is testable locally.
const STUBS = `CREATE TABLE public.shop_orders(id uuid PRIMARY KEY);
  INSERT INTO public.shop_orders(id) VALUES ('00000000-0000-4000-8000-0000000000a1'), ('00000000-0000-4000-8000-0000000000a2');`
async function fresh(): Promise<any> {
  const db = new PGliteCtor()
  await db.exec(ROLES)
  await db.exec(STUBS)
  return db
}
const A1 = "00000000-0000-4000-8000-0000000000a1"
const A2 = "00000000-0000-4000-8000-0000000000a2"
const T = "00000000-0000-4000-8000-0000000000b1"
const ins = (order: string, status?: string) =>
  `INSERT INTO public.kuntanii_report_requests(shop_order_id, tracking_id, phone_last4${status ? ", status" : ""}) VALUES ('${order}', '${T}', '1234'${status ? `, '${status}'` : ""})`
async function code23(db: any, sql: string): Promise<string> {
  try { await db.exec(sql) } catch (e: any) { return e.code }
  return ""
}

describe.skipIf(!PGliteCtor)("0213 in PGlite", () => {
  it("the self-rolling-back run string reports SELFTEST_OK and leaves no table behind", async () => {
    const db = await fresh()
    await expect(db.exec(buildRunString(migration(), read(SELFTEST_FILE)))).rejects.toThrow(/^SELFTEST_OK 0213/)
    await db.exec("ROLLBACK")
    const r = await db.query("select to_regclass('public.kuntanii_report_requests') as t")
    expect(r.rows[0].t).toBeNull()
  }, 60_000)

  it("applies twice, defaults to pending, and refuses duplicates, bad status and orphans", async () => {
    const db = await fresh()
    await db.exec(migration())
    await db.exec(migration())
    await db.exec(ins(A1))
    const r = await db.query("select status from public.kuntanii_report_requests")
    expect(r.rows[0].status).toBe("pending")
    expect(await code23(db, ins(A1))).toBe("23505")
    expect(await code23(db, ins(A2, "other"))).toBe("23514")
    expect(await code23(db, ins("00000000-0000-4000-8000-0000000000ff"))).toBe("23503")
    expect(await code23(db, ins(A2, "dismissed"))).toBe("")
  }, 60_000)

  it("client roles have no access", async () => {
    const db = await fresh()
    await db.exec(migration())
    const r = await db.query(
      "select has_table_privilege('anon','public.kuntanii_report_requests','select') a, has_table_privilege('authenticated','public.kuntanii_report_requests','select') u, has_table_privilege('service_role','public.kuntanii_report_requests','select') s",
    )
    expect(r.rows[0]).toEqual({ a: false, u: false, s: true })
  }, 60_000)
})
