import { describe, it, expect, vi } from "vitest"
import { buildFraudGuardSummary, digestSms, runFraudGuardDigest, type FraudGuardSummary } from "./digest"

const empty: FraudGuardSummary = { evaluated: 0, byRule: {}, latest: [] }

describe("digestSms", () => {
  it("zero fails: says nothing would have been held, and that nothing was blocked", () => {
    const s = digestSms({ ...empty, evaluated: 12 }, "2026-12-05")
    expect(s).toBe("Fraud Guard (watch mode) 2026-12-05: 12 checked, 0 would have been held. Nothing was blocked. Details: /admin/security")
    expect(s).toContain("0 would have been held")
    expect(s).toContain("Nothing was blocked")
  })

  it("lists per-rule fails, ignoring exempt and unknown", () => {
    const s = digestSms(
      {
        evaluated: 40,
        byRule: { H1: { fails: 3, exempt: 5, unknown: 2 }, C1: { fails: 1, exempt: 0, unknown: 0 }, C2: { fails: 0, exempt: 9, unknown: 4 } },
        latest: [],
      },
      "2026-12-05"
    )
    expect(s).toContain("4 would have been held (H1 3, C1 1).")
    expect(s).not.toContain("C2")
  })
})

type Rows = Record<string, any[]>
function fakeDb(rows: Rows, errorTable?: string) {
  const calls: Array<[string, string, unknown[]]> = []
  return {
    calls,
    from(table: string) {
      const b: any = new Proxy(
        {},
        {
          get(_t, prop: string) {
            if (prop === "then") {
              return (res: (v: unknown) => void) =>
                res(table === errorTable ? { data: null, error: { message: "x" } } : { data: rows[table] ?? [], error: null })
            }
            return (...args: unknown[]) => {
              calls.push([table, prop, args])
              return b
            }
          },
        }
      )
      return b
    },
  }
}

describe("buildFraudGuardSummary", () => {
  it("sums evaluated over runs, counts verdicts per rule and returns PII-free latest flags", async () => {
    const db = fakeDb({
      fraud_guard_runs: [{ evaluated: 10 }, { evaluated: 5 }, { evaluated: null }],
      fraud_guard_events: [
        { rule: "H1", verdict: "fail" },
        { rule: "H1", verdict: "fail" },
        { rule: "H1", verdict: "exempt" },
        { rule: "C1", verdict: "unknown" },
      ],
    })
    const s = await buildFraudGuardSummary(db, "2026-12-04T00:00:00.000Z")
    expect(s.evaluated).toBe(15)
    expect(s.byRule).toEqual({ H1: { fails: 2, exempt: 1, unknown: 0 }, C1: { fails: 0, exempt: 0, unknown: 1 } })
    const selects = db.calls.filter(([, p]) => p === "select").map(([, , a]) => String(a[0]))
    for (const sel of selects) expect(sel).not.toMatch(/detail|user_id|phone|email|name/)
  })

  it("throws when a read fails so callers never report a false all-clear", async () => {
    await expect(buildFraudGuardSummary(fakeDb({}, "fraud_guard_runs"), "2026-12-04T00:00:00.000Z")).rejects.toThrow()
  })
})

describe("runFraudGuardDigest", () => {
  const mkDb = (settings: unknown, error = false) => ({
    from(table: string) {
      if (table === "fraud_guard_settings") {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: settings, error: error ? { message: "x" } : null }) }) }) }
      }
      return fakeDb({ fraud_guard_runs: [{ evaluated: 3 }], fraud_guard_events: [] }).from(table)
    },
  })
  const now = () => Date.parse("2026-12-05T06:00:00.000Z")

  it("sends one SMS through notifyAdmins when enabled", async () => {
    const notify = vi.fn(async () => {})
    await runFraudGuardDigest(mkDb({ digest_enabled: true }), notify, now)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("2026-12-05: 3 checked"), "fraud_guard_digest", undefined, false)
  })

  it("sends nothing when disabled, missing or unreadable", async () => {
    for (const db of [mkDb({ digest_enabled: false }), mkDb(null), mkDb(null, true)]) {
      const notify = vi.fn(async () => {})
      await runFraudGuardDigest(db, notify, now)
      expect(notify).not.toHaveBeenCalled()
    }
  })
})
