import { describe, it, expect, vi } from "vitest"
import { FRAUD_GUARD_SOURCES, runFraudGuardSweep } from "./scan"

type RpcResult = { data: unknown; error: { message?: string } | null }
type RpcImpl = (fn: string, args: Record<string, unknown>) => RpcResult | Promise<RpcResult>

/** Fake client: a settings read, a run-row insert/update recorder and a scripted rpc. */
function fake(opts: { scan?: boolean | null; settingsError?: boolean; rpc?: RpcImpl } = {}) {
  const runs: Record<number, Record<string, unknown>> = {}
  const updates: { id: number; patch: Record<string, unknown> }[] = []
  let nextId = 1
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) =>
    opts.rpc ? opts.rpc(fn, args) : { data: { evaluated: 1, fails: 0, exempt: 0, next_ts: null, next_id: null, done: true }, error: null }
  )
  const client = {
    rpc,
    from: vi.fn((table: string) => {
      if (table === "fraud_guard_settings") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () =>
                opts.settingsError
                  ? { data: null, error: { message: "boom" } }
                  : { data: opts.scan === null ? null : { scan_enabled: opts.scan ?? true }, error: null },
            }),
          }),
        }
      }
      if (table === "fraud_guard_runs") {
        return {
          insert: (row: Record<string, unknown>) => ({
            select: () => ({
              single: async () => {
                const id = nextId++
                runs[id] = { ...row }
                return { data: { id }, error: null }
              },
            }),
          }),
          update: (patch: Record<string, unknown>) => ({
            eq: async (_c: string, id: number) => {
              updates.push({ id, patch })
              runs[id] = { ...runs[id], ...patch }
              return { error: null }
            },
          }),
        }
      }
      throw new Error("unexpected table " + table)
    }),
  }
  return { client, rpc, runs, updates }
}

const page = (o: Record<string, unknown>) => ({ data: { evaluated: 0, fails: 0, exempt: 0, next_ts: null, next_id: null, done: true, ...o }, error: null })

describe("FRAUD_GUARD_SOURCES", () => {
  it("lists the 13 value-out sources then credits", () => {
    expect(FRAUD_GUARD_SOURCES).toHaveLength(14)
    expect(FRAUD_GUARD_SOURCES[0]).toBe("orders")
    expect(FRAUD_GUARD_SOURCES[12]).toBe("user_subscriptions")
    expect(FRAUD_GUARD_SOURCES[13]).toBe("credits")
  })
})

describe("runFraudGuardSweep", () => {
  it("makes no calls and no run rows when scan is disabled", async () => {
    const f = fake({ scan: false })
    expect(await runFraudGuardSweep(f.client, () => 0)).toEqual([])
    expect(f.rpc).not.toHaveBeenCalled()
    expect(Object.keys(f.runs)).toHaveLength(0)
  })

  it("does nothing when settings cannot be read or the row is missing", async () => {
    for (const f of [fake({ settingsError: true }), fake({ scan: null })]) {
      expect(await runFraudGuardSweep(f.client, () => 0)).toEqual([])
      expect(f.rpc).not.toHaveBeenCalled()
    }
  })

  it("pages with the returned cursor and sums totals", async () => {
    const f = fake({
      rpc: (fn, args) => {
        if (fn !== "fraud_guard_eval_orders") return page({ done: true })
        if (args.p_after_ts == null) return page({ evaluated: 300, fails: 2, exempt: 1, next_ts: "2026-12-01T00:00:00Z", next_id: "abc", done: false })
        return page({ evaluated: 50, fails: 1, exempt: 0, done: true })
      },
    })
    const out = await runFraudGuardSweep(f.client, () => 0)
    const orderCalls = f.rpc.mock.calls.filter((c) => c[0] === "fraud_guard_eval_orders")
    expect(orderCalls).toHaveLength(2)
    expect(orderCalls[0][1]).toEqual({ p_after_ts: null, p_after_id: null, p_limit: 300 })
    expect(orderCalls[1][1]).toEqual({ p_after_ts: "2026-12-01T00:00:00Z", p_after_id: "abc", p_limit: 300 })
    expect(out[0]).toEqual({ source: "orders", evaluated: 350, fails: 3, exempt: 1 })
    const u = f.updates.find((x) => x.patch.evaluated === 350)
    expect(u?.patch.fails).toBe(3)
    expect(u?.patch.finished_at).toBeTruthy()
    expect(u?.patch.error ?? null).toBeNull()
  })

  it("runs every source, then roles once", async () => {
    const f = fake()
    const out = await runFraudGuardSweep(f.client, () => 0)
    expect(out.map((r) => r.source)).toEqual([...FRAUD_GUARD_SOURCES, "roles"])
    expect(f.rpc.mock.calls.filter((c) => c[0] === "fraud_guard_eval_roles")).toEqual([["fraud_guard_eval_roles", { p_limit: 300 }]])
  })

  it("isolates a throwing source and records its error", async () => {
    const f = fake({
      rpc: (fn) => {
        if (fn === "fraud_guard_eval_shop_orders") throw new Error("kaboom 0244000000")
        return page({ evaluated: 1 })
      },
    })
    const out = await runFraudGuardSweep(f.client, () => 0)
    const bad = out.find((r) => r.source === "shop_orders")!
    expect(bad.error).toContain("kaboom")
    expect(out.find((r) => r.source === "api_orders")!.evaluated).toBe(1)
    expect(out.find((r) => r.source === "roles")).toBeTruthy()
    expect(f.updates.some((u) => typeof u.patch.error === "string")).toBe(true)
  })

  it("records an RPC error object and truncates long messages", async () => {
    const f = fake({ rpc: (fn) => (fn === "fraud_guard_eval_orders" ? { data: null, error: { message: "x".repeat(2000) } } : page({})) })
    const out = await runFraudGuardSweep(f.client, () => 0)
    expect(out[0].error!.length).toBeLessThanOrEqual(500)
    expect(out[1].error).toBeUndefined()
  })

  it("stops when the budget is spent and records partial totals", async () => {
    let t = 0
    const f = fake({
      rpc: (fn) => {
        t += 40
        return page({ evaluated: 10, fails: 1, next_ts: "2026-12-01T00:00:00Z", next_id: "z", done: false })
      },
    })
    const out = await runFraudGuardSweep(f.client, () => t, 100)
    // 3 calls fit (checked at 0, 40, 80); the 4th check sees 120 >= 100.
    expect(f.rpc).toHaveBeenCalledTimes(3)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ source: "orders", evaluated: 30, fails: 3 })
    expect(f.updates.at(-1)?.patch.finished_at).toBeTruthy()
    expect(f.updates.at(-1)?.patch.evaluated).toBe(30)
    expect(f.rpc.mock.calls.some((c) => c[0] === "fraud_guard_eval_roles")).toBe(false)
  })
})
