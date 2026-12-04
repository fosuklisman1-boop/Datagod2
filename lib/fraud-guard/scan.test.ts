import { describe, it, expect, vi } from "vitest"
import { FRAUD_GUARD_SOURCES, runFraudGuardSweep } from "./scan"

type RpcResult = { data: unknown; error: { message?: string } | null }
type RpcImpl = (fn: string, args: Record<string, unknown>) => RpcResult | Promise<RpcResult>

/** Fake client: a settings read, a run-row insert/update recorder and a scripted rpc. */
function fake(
  opts: { scan?: boolean | null; settingsError?: boolean; rpc?: RpcImpl; cursors?: Record<string, { after_ts: string | null; after_id: string | null }>; cursorReadError?: boolean; cursorWriteError?: boolean } = {}
) {
  const cursors: Record<string, { after_ts: string | null; after_id: string | null }> = opts.cursors ?? {}
  const cursorWrites: Array<{ source: string; after_ts: string | null; after_id: string | null }> = []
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
      if (table === "fraud_guard_cursors") {
        return {
          select: async () =>
            opts.cursorReadError
              ? { data: null, error: { message: "cursor read boom" } }
              : { data: Object.entries(cursors).map(([source, c]) => ({ source, ...c })), error: null },
          upsert: async (row: { source: string; after_ts: string | null; after_id: string | null }) => {
            if (opts.cursorWriteError) return { error: { message: "cursor write boom" } }
            cursorWrites.push({ source: row.source, after_ts: row.after_ts, after_id: row.after_id })
            cursors[row.source] = { after_ts: row.after_ts, after_id: row.after_id }
            return { error: null }
          },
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
  return { client, rpc, runs, updates, cursors, cursorWrites }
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
    // Each source gets one page (its slice is gone after it), until the whole budget is spent: pages at t=0, 40, 80.
    expect(f.rpc).toHaveBeenCalledTimes(3)
    expect(out.map((r) => r.source)).toEqual(["orders", "shop_orders", "api_orders"])
    expect(out[0]).toMatchObject({ source: "orders", evaluated: 10, fails: 1 })
    expect(f.updates.at(-1)?.patch.finished_at).toBeTruthy()
    expect(f.rpc.mock.calls.some((c) => c[0] === "fraud_guard_eval_roles")).toBe(false)
  })
})

describe("runFraudGuardSweep fair slices and cursors", () => {
  it("a slow orders source still lets credits and roles run in the same sweep", async () => {
    let t = 0
    const f = fake({
      rpc: (fn) => {
        if (fn === "fraud_guard_eval_orders") {
          t += 400 // every orders page eats 40% of the budget and never finishes
          return page({ evaluated: 300, next_ts: "2026-12-04T01:00:00Z", next_id: "o" + t, done: false })
        }
        return page({ evaluated: 1 })
      },
    })
    const out = await runFraudGuardSweep(f.client, () => t, 1000)
    const names = f.rpc.mock.calls.map((c) => c[0])
    expect(names.filter((n) => n === "fraud_guard_eval_orders")).toHaveLength(1) // capped by its slice (one page)
    expect(names).toContain("fraud_guard_eval_credits")
    expect(names).toContain("fraud_guard_eval_roles")
    expect(out.map((r) => r.source)).toEqual([...FRAUD_GUARD_SOURCES, "roles"])
    // the unfinished orders cursor is saved for the next sweep
    expect(f.cursors.orders).toEqual({ after_ts: "2026-12-04T01:00:00Z", after_id: "o400" })
  })

  it("resumes each source from its saved cursor on the next sweep", async () => {
    const f = fake({
      cursors: { orders: { after_ts: "2026-12-04T02:00:00Z", after_id: "resume-me" } },
    })
    await runFraudGuardSweep(f.client, () => 0)
    const first = f.rpc.mock.calls.find((c) => c[0] === "fraud_guard_eval_orders")!
    expect(first[1]).toEqual({ p_after_ts: "2026-12-04T02:00:00Z", p_after_id: "resume-me", p_limit: 300 })
    const other = f.rpc.mock.calls.find((c) => c[0] === "fraud_guard_eval_credits")!
    expect(other[1]).toEqual({ p_after_ts: null, p_after_id: null, p_limit: 300 })
  })

  it("saves the cursor after each page and resets it to NULL when done", async () => {
    const f = fake({
      rpc: (fn, args) => {
        if (fn !== "fraud_guard_eval_orders") return page({})
        if (args.p_after_ts == null) return page({ evaluated: 300, next_ts: "2026-12-04T03:00:00Z", next_id: "p1", done: false })
        return page({ evaluated: 5, done: true })
      },
    })
    await runFraudGuardSweep(f.client, () => 0)
    const w = f.cursorWrites.filter((x) => x.source === "orders")
    expect(w).toEqual([
      { source: "orders", after_ts: "2026-12-04T03:00:00Z", after_id: "p1" },
      { source: "orders", after_ts: null, after_id: null },
    ])
    expect(f.cursors.orders).toEqual({ after_ts: null, after_id: null })
  })

  it("roles keeps calling while done is false, within its slice", async () => {
    let n = 0
    const f = fake({
      rpc: (fn) => {
        if (fn !== "fraud_guard_eval_roles") return page({})
        n++
        return page({ evaluated: 300, done: n >= 3 })
      },
    })
    const out = await runFraudGuardSweep(f.client, () => 0)
    expect(f.rpc.mock.calls.filter((c) => c[0] === "fraud_guard_eval_roles")).toHaveLength(3)
    expect(out.find((r) => r.source === "roles")!.evaluated).toBe(900)
    expect(f.cursorWrites.some((x) => x.source === "roles")).toBe(false)
  })

  it("fails open when the cursor read or write fails: starts from NULL and records the error", async () => {
    const r = fake({ cursorReadError: true, cursors: { orders: { after_ts: "2026-12-04T02:00:00Z", after_id: "x" } } })
    const out = await runFraudGuardSweep(r.client, () => 0)
    expect(r.rpc.mock.calls.find((c) => c[0] === "fraud_guard_eval_orders")![1]).toEqual({ p_after_ts: null, p_after_id: null, p_limit: 300 })
    expect(out.map((x) => x.source)).toEqual([...FRAUD_GUARD_SOURCES, "roles"])
    expect(Object.values(r.runs).some((x) => typeof x.error === "string" && String(x.error).includes("cursor read boom"))).toBe(true)

    const w = fake({ cursorWriteError: true })
    const out2 = await runFraudGuardSweep(w.client, () => 0)
    expect(out2).toHaveLength(FRAUD_GUARD_SOURCES.length + 1)
    expect(out2.find((x) => x.source === "orders")!.error).toContain("cursor write boom")
  })
})
