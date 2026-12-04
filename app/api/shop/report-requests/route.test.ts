import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  user: { id: "u1" } as { id: string } | null,
  myShop: { id: "shop-1" } as { id: string } | null,
  orders: [] as Array<{ id: string; shop_id: string }>,
  orderQueries: [] as any[],
  pending: [{ id: "r1" }] as any[],
  decide: { ok: true, reportReference: "RPT-2" } as any,
  decideCalls: [] as any[],
  listCalls: [] as any[],
  verdictRefs: [] as any[],
}))

vi.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    auth: { getUser: async () => ({ data: { user: h.user }, error: h.user ? null : { message: "bad" } }) },
    from: (table: string) => {
      const eqs: Array<[string, unknown]> = []
      const chain: any = {
        select: () => chain,
        eq: (c: string, v: unknown) => (eqs.push([c, v]), chain),
        // Rows come from a fixture filtered by BOTH the eq filters and the requested ids.
        in: async (_c: string, ids: string[]) => {
          h.orderQueries.push({ eqs: [...eqs], ids })
          const rows = h.orders.filter((o) => eqs.every(([c, v]) => (o as any)[c] === v) && ids.includes(o.id))
          return { data: rows.map((o) => ({ id: o.id })), error: null }
        },
        maybeSingle: async () => ({ data: h.myShop, error: null }),
      }
      return chain
    },
  },
}))
vi.mock("@/lib/kuntanii-report/eligibility", () => ({
  refKey: (r: any) => `${r.orderType}:${r.orderId}`,
  loadReportVerdicts: async (_d: unknown, refs: any[]) => {
    h.verdictRefs = refs
    return new Map(refs.map((r) => [`shop:${r.orderId}`, r.orderId === "a" ? { eligible: true, trackingId: "TRK-1" } : { eligible: false, reason: "too_soon", trackingId: "TRK-2", reportId: "R" }]))
  },
}))
vi.mock("@/lib/kuntanii-report/requests", () => ({
  listPendingRequests: async (i: any) => (h.listCalls.push(i), h.pending),
  decideRequest: async (i: any) => (h.decideCalls.push(i), h.decide),
}))

import { GET, POST } from "./route"

const get = (qs = "", token: string | null = "tok") =>
  GET(new Request("http://x/api/shop/report-requests" + qs, { headers: token ? { authorization: `Bearer ${token}` } : {} }) as any)
const post = (body: unknown, token: string | null = "tok") =>
  POST(new Request("http://x", { method: "POST", body: JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} }) as any)

beforeEach(() => {
  Object.assign(h, { user: { id: "u1" }, myShop: { id: "shop-1" }, orders: [{ id: "a", shop_id: "shop-1" }, { id: "b", shop_id: "shop-1" }, { id: "zzz", shop_id: "other-shop" }], orderQueries: [], decide: { ok: true, reportReference: "RPT-2" }, decideCalls: [], listCalls: [], verdictRefs: [] })
})

describe("/api/shop/report-requests", () => {
  it("401 without a token (GET and POST)", async () => {
    expect((await get("", null)).status).toBe(401)
    expect((await post({}, null)).status).toBe(401)
  })
  it("lists pending requests scoped to the owner's shop", async () => {
    const res = await get()
    expect(await res.json()).toEqual({ requests: [{ id: "r1" }] })
    expect(h.listCalls).toEqual([{ shopId: "shop-1" }])
  })
  it("eligibility only covers the owner's own orders and exposes no ids", async () => {
    const res = await get("?eligibility=a,b,zzz") // zzz belongs to another shop
    const body = await res.json()
    expect(h.orderQueries).toEqual([{ eqs: [["shop_id", "shop-1"]], ids: ["a", "b", "zzz"] }])
    expect(body.verdicts).not.toHaveProperty("zzz")
    expect(body).toEqual({ verdicts: { a: { eligible: true }, b: { eligible: false, reason: "too_soon" } } })
    expect(h.verdictRefs.map((r: any) => r.orderId)).toEqual(["a", "b"])
    expect(JSON.stringify(body)).not.toContain("TRK")
  })
  it("empty eligibility gives empty verdicts", async () => {
    expect(await (await get("?eligibility=")).json()).toEqual({ verdicts: {} })
  })
  it("POST decides with ownerShopId and owner actor", async () => {
    const res = await post({ requestId: "r1", decision: "confirm" })
    expect(await res.json()).toEqual({ success: true, reportReference: "RPT-2" })
    expect(h.decideCalls).toEqual([{ requestId: "r1", decision: "confirm", actor: "owner", actorUserId: "u1", ownerShopId: "shop-1" }])
  })
  it("POST passes through a 404 from another shop's request", async () => {
    h.decide = { ok: false, status: 404, error: "Request not found" }
    expect((await post({ requestId: "r9", decision: "dismiss" })).status).toBe(404)
  })
  it.each([{}, { requestId: "r1" }, { requestId: "r1", decision: "nuke" }, { decision: "confirm" }])("POST rejects %j with 400", async (b) => {
    expect((await post(b)).status).toBe(400)
    expect(h.decideCalls).toEqual([])
  })
})
