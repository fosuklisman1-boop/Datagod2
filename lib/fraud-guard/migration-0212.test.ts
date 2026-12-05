// migrations/0212_fraud_guard_indexes.sql: shape checks only (CREATE INDEX CONCURRENTLY cannot run in PGlite's transaction tests,
// and on prod each statement is sent on its own request). Nothing here touches a real database.
import { describe, it, expect } from "vitest"
import { readFileSync } from "fs"
import { join } from "path"
import { code } from "../ai-console/migration-0189-run"

const sql = () => code(readFileSync(join(process.cwd(), "migrations", "0212_fraud_guard_indexes.sql"), "utf8").replace(/\r\n/g, "\n"))
const statements = () => sql().split(";").map((s) => s.trim()).filter(Boolean)

describe("0212 index migration", () => {
  it("has no transaction wrapper (CONCURRENTLY cannot run inside one)", () => {
    expect(sql()).not.toMatch(/\b(BEGIN|COMMIT|ROLLBACK)\b/i)
  })

  it("every statement is an additive CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS on public", () => {
    const st = statements()
    expect(st.length).toBeGreaterThan(0)
    for (const s of st) expect(s).toMatch(/^CREATE (UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS \w+ ON public\.\w+ /)
  })

  it("carries the unique dealer-upgrade payment reference index the 23505 path relies on", () => {
    expect(sql()).toMatch(/CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS user_subscriptions_payment_reference_uniq ON public\.user_subscriptions \(payment_reference\) WHERE payment_reference IS NOT NULL/)
  })

  it("indexes the evaluator probes that had no index on prod", () => {
    const s = sql()
    expect(s).toMatch(/ON public\.transactions \(reference_id\)/)
    expect(s).toMatch(/ON public\.payment_attempts \(order_id\)/)
    expect(s).toMatch(/ON public\.hubtel_transactions \(hubtel_order_id\)/)
  })
})
