import { beforeEach, describe, expect, it, vi } from "vitest"

const OID = "11111111-1111-4111-8111-111111111111"
const h = vi.hoisted(() => ({
  user: { id: "u1" } as { id: string } | null,
  myShop: { id: "shop-1" } as { id: string } | null,
  order: { id: "11111111-1111-4111-8111-111111111111", shop_id: "shop-1" } as any,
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

const call = (token: string | null = "tok", orderId = OID) =>
  POST(new Request("http://x", { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {} }) as any, {
    params: Promise.resolve({ orderId }),
  })

beforeEach(() => {
  Object.assign(h, {
    user: { id: "u1" }, myShop: { id: "shop-1" }, order: { id: OID, shop_id: "shop-1" }, allowed: true,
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
    h.order = { id: OID, shop_id: "other-shop" }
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
    expect(await res.json()).toEqual({ success: true, message: "Reported.", reportReference: "RPT-1" })
    expect(h.fileCalls).toEqual([{ ref: { orderType: "shop", orderId: OID }, actor: "owner", actorUserId: "u1" }])
  })
  it("404 for a non-UUID order id, before any lookup or filing", async () => {
    const res = await call("tok", "not-a-uuid")
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: "Order not found" })
    expect(h.fileCalls).toEqual([])
  })
  it("a block gets owner-safe copy, no reason code", async () => {
    h.fileResult = { ok: false, status: 400, reason: "too_soon", error: "Please wait at least 15 minutes (Kuntanii)" }
    const res = await call()
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "This order can't be reported." })
  })
  it("already reported -> safe copy plus reported:true", async () => {
    h.fileResult = { ok: false, status: 400, reason: "report_open", error: "A report is already open" }
    const res = await call()
    expect(await res.json()).toEqual({ error: "Already reported.", reported: true })
  })
  it("no response body ever contains the supplier name, for every outcome", async () => {
    const leaky = "Kuntanii kuntanii_not_received_reports failed"
    const outcomes: any[] = [
      { ok: true, reportReference: "RPT-1", trackingId: "TRK-9", warning: "Report sent to Kuntanii but could not be saved locally." },
      ...["no_attempt", "not_kuntanii", "not_completed", "order_not_completed", "too_soon", "already_reported", "report_open"].map((reason) => ({ ok: false, status: 400, reason, error: leaky })),
      { ok: false, status: 503, reason: "filing_failed", error: leaky },
      { ok: false, status: 401, reason: "filing_failed", error: leaky },
      { ok: false, status: 500, reason: "something_new", error: leaky },
    ]
    for (const o of outcomes) {
      h.fileResult = o
      const text = await (await call()).text()
      expect(text.toLowerCase()).not.toContain("kuntanii")
      expect(text).not.toContain("warning")
    }
    h.fileThrows = true
    expect((await (await call()).text()).toLowerCase()).not.toContain("kuntanii")
  })
  it("filing_failed is a 502 with retry copy", async () => {
    h.fileResult = { ok: false, status: 429, reason: "filing_failed", error: "slow" }
    const res = await call()
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: "Could not file the report. Please try again later." })
  })
  it("502 when filing throws", async () => {
    h.fileThrows = true
    const res = await call()
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: "Could not file the report. Please try again later." })
  })
})
