import { beforeEach, describe, expect, it, vi } from "vitest"

// Security audit 2026-12-02 (HIGH): /api/push/subscribe took userId from the body with no login, so anyone could
// bind their own browser to another user's push stream (and read that user's order/wallet notifications).
// /api/push/unsubscribe deleted any endpoint with no login. Both now derive the user from the Bearer token.

const h = vi.hoisted(() => {
  const state = {
    tokenUser: { "good-token": { id: "user-A" } } as Record<string, { id: string }>,
    ops: [] as { table: string; op: string; args: unknown[] }[],
  }
  const chain = (table: string) => {
    const rec = (op: string) => (...args: unknown[]) => (state.ops.push({ table, op, args }), c)
    const c: any = { upsert: rec("upsert"), delete: rec("delete"), eq: rec("eq") }
    c.then = (res: any, rej: any) => Promise.resolve({ data: null, error: null }).then(res, rej)
    return c
  }
  const admin = {
    from: chain,
    auth: {
      getUser: async (t: string) => {
        const user = state.tokenUser[t] ?? null
        return { data: { user }, error: user ? null : { message: "bad jwt" } }
      },
    },
  }
  return { state, admin }
})

vi.mock("@/lib/supabase", () => ({ supabaseAdmin: h.admin }))

import { POST as subscribe } from "./route"
import { POST as unsubscribe } from "../unsubscribe/route"

const SUB = { endpoint: "https://push.example/ep-1", keys: { p256dh: "p", auth: "a" } }
const req = (path: string, body: unknown, token?: string) =>
  new Request(`http://x${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })

beforeEach(() => { h.state.ops = [] })

describe("push/subscribe", () => {
  it("no login: 401, nothing saved", async () => {
    const res = await subscribe(req("/api/push/subscribe", { subscription: SUB, userId: "victim" }))
    expect(res.status).toBe(401)
    expect(h.state.ops).toHaveLength(0)
  })

  it("bad token: 401, nothing saved", async () => {
    const res = await subscribe(req("/api/push/subscribe", { subscription: SUB, userId: "victim" }, "forged"))
    expect(res.status).toBe(401)
    expect(h.state.ops).toHaveLength(0)
  })

  it("saves under the token's user, ignoring a body userId", async () => {
    const res = await subscribe(req("/api/push/subscribe", { subscription: SUB, userId: "victim" }, "good-token"))
    expect(res.status).toBe(200)
    const up = h.state.ops.find((o) => o.op === "upsert")!
    expect((up.args[0] as any).user_id).toBe("user-A")
  })

  it("still validates the subscription", async () => {
    const res = await subscribe(req("/api/push/subscribe", { subscription: { endpoint: "x" } }, "good-token"))
    expect(res.status).toBe(400)
  })
})

describe("push/unsubscribe", () => {
  it("no login: 401, nothing deleted", async () => {
    const res = await unsubscribe(req("/api/push/unsubscribe", { endpoint: SUB.endpoint }))
    expect(res.status).toBe(401)
    expect(h.state.ops).toHaveLength(0)
  })

  it("deletes only the caller's own row for that endpoint", async () => {
    const res = await unsubscribe(req("/api/push/unsubscribe", { endpoint: SUB.endpoint }, "good-token"))
    expect(res.status).toBe(200)
    expect(h.state.ops).toContainEqual({ table: "push_subscriptions", op: "eq", args: ["endpoint", SUB.endpoint] })
    expect(h.state.ops).toContainEqual({ table: "push_subscriptions", op: "eq", args: ["user_id", "user-A"] })
  })
})
