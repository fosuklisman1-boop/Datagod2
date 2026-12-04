import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  user: { id: "u1" } as { id: string } | null,
  myShop: { id: "shop-1" } as { id: string } | null,
  order: { id: "o1", shop_id: "shop-1" } as any,
  allowed: true,
  fileResult: { ok: true, reportReference: "RPT-1", trackingId: "TRK-9" } as any,
  fileThrows: false,
  fileCalls: [] as any[],
  limitCalls: [] as any[],
}))

vi.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    auth: { getUser: async () => ({ data: { user: h.user }, error: h.user ? null : { message: "bad" } }) },
    from: (table: string) => {
      const chain: any = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: table === "user_shops" ? h.myShop : h.order, error: null }) }
      return chain
    },
  },
}))
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async (...a: any[]) => (h.limitCalls.push(a.slice(1)), { allowed: h.allowed }) }))
vi.mock("@/lib/kuntanii-report/file-for-order", () => ({
  fileForOrder: async (i: any) => {
    h.fileCalls.push(i)
    if (h.fileThrows) throw new Error("down")
    return h.fileResult
  },
}))

import { POST } from "./route"

const call = (token: string | null = "tok") =>
  POST(new Request("http://x", { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {} }) as any, {
    params: Promise.resolve({ orderId: "o1" }),
  })

beforeEach(() => {
  Object.assign(h, {
    user: { id: "u1" }, myShop: { id: "shop-1" }, order: { id: "o1", shop_id: "shop-1" }, allowed: true,
    fileResult: { ok: true, reportReference: "RPT-1", trackingId: "TRK-9" }, fileThrows: false, fileCalls: [], limitCalls: [],
  })
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("POST /api/shop/orders/[orderId]/report-not-received", () => {
  it("401 without a token, and files nothing", async () => {
    expect((await call(null)).status).toBe(401)
    expect(h.fileCalls).toEqual([])
  })
  it("401 for a bad token", async () => {
    h.user = null
    expect((await call()).status).toBe(401)
  })
  it("404 and no filing when the order belongs to another shop", async () => {
    h.order = { id: "o1", shop_id: "other-shop" }
    expect((await call()).status).toBe(404)
    expect(h.fileCalls).toEqual([])
  })
  it("404 when the user has no shop", async () => {
    h.myShop = null
    expect((await call()).status).toBe(404)
    expect(h.fileCalls).toEqual([])
  })
  it("404 when the order does not exist", async () => {
    h.order = null
    expect((await call()).status).toBe(404)
  })
  it("rate limits per user with the agreed numbers", async () => {
    await call()
    expect(h.limitCalls[0]).toEqual(["shop-report-not-received", 10, 60_000, "u1"])
    h.allowed = false
    expect((await call()).status).toBe(429)
    expect(h.fileCalls.length).toBe(1)
  })
  it("files as owner and returns the reference", async () => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, reportReference: "RPT-1" })
    expect(h.fileCalls).toEqual([{ ref: { orderType: "shop", orderId: "o1" }, actor: "owner", actorUserId: "u1" }])
  })
  it("passes a block through with its status", async () => {
    h.fileResult = { ok: false, status: 400, reason: "too_soon", error: "wait" }
    const res = await call()
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe("wait")
  })
  it("502 when filing throws", async () => {
    h.fileThrows = true
    expect((await call()).status).toBe(502)
  })
})
