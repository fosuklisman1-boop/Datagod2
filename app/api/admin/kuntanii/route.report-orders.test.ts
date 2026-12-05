import { beforeEach, describe, expect, it, vi } from "vitest"

const verifyAdminAccess = vi.fn()
const fileForOrder = vi.fn()
const fileForOrders = vi.fn()
const loadReportVerdicts = vi.fn()
const listPendingRequests = vi.fn()
const decideRequest = vi.fn()

vi.mock("@/lib/admin-auth", () => ({ verifyAdminAccess: (...a: any[]) => verifyAdminAccess(...a) }))
vi.mock("@/lib/supabase", () => ({ supabaseAdmin: { from: vi.fn() } }))
vi.mock("@/lib/mtn-providers/kuntanii-provider", () => ({ DELIVERY_MODE_KEY: "k", getDeliveryMode: vi.fn() }))
vi.mock("@/lib/mtn-providers/kuntanii-client", () => ({ createKuntaniiClient: vi.fn() }))
vi.mock("@/lib/mtn-providers/kuntanii-disputes", () => ({ fileNotReceived: vi.fn(), refreshDispute: vi.fn() }))
vi.mock("@/lib/kuntanii-report/eligibility", () => ({
  refKey: (r: any) => `${r.orderType}:${r.orderId}`,
  loadReportVerdicts: (...a: any[]) => loadReportVerdicts(...a),
}))
vi.mock("@/lib/kuntanii-report/file-for-order", () => ({
  fileForOrder: (...a: any[]) => fileForOrder(...a),
  fileForOrders: (...a: any[]) => fileForOrders(...a),
}))
vi.mock("@/lib/kuntanii-report/requests", () => ({
  listPendingRequests: (...a: any[]) => listPendingRequests(...a),
  decideRequest: (...a: any[]) => decideRequest(...a),
}))

import { POST, maxDuration } from "./route"

it("allows enough time for 50 sequential supplier calls", () => {
  expect(maxDuration).toBe(300)
})

const ID1 = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const REQ = "33333333-3333-4333-8333-333333333333"

function call(body: unknown) {
  return POST({ json: async () => body } as any)
}

beforeEach(() => {
  vi.clearAllMocks()
  verifyAdminAccess.mockResolvedValue({ isAdmin: true, userId: "admin-1", errorResponse: null })
})

describe("kuntanii report actions", () => {
  const bodies: Record<string, any> = {
    "report-eligibility": { action: "report-eligibility", refs: [{ orderType: "bulk", orderId: ID1 }] },
    "report-order": { action: "report-order", ref: { orderType: "bulk", orderId: ID1 } },
    "report-orders": { action: "report-orders", refs: [{ orderType: "bulk", orderId: ID1 }] },
    "report-requests": { action: "report-requests" },
    "decide-request": { action: "decide-request", requestId: REQ, decision: "confirm" },
  }

  for (const [name, body] of Object.entries(bodies)) {
    it(`${name}: non-admin gets 403 and nothing runs`, async () => {
      verifyAdminAccess.mockResolvedValue({
        isAdmin: false,
        userId: null,
        errorResponse: new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }),
      })
      const res = await call(body)
      expect(res.status).toBe(403)
      expect(fileForOrder).not.toHaveBeenCalled()
      expect(fileForOrders).not.toHaveBeenCalled()
      expect(loadReportVerdicts).not.toHaveBeenCalled()
      expect(listPendingRequests).not.toHaveBeenCalled()
      expect(decideRequest).not.toHaveBeenCalled()
    })
  }

  it("report-eligibility returns verdicts keyed by refKey", async () => {
    loadReportVerdicts.mockResolvedValue(
      new Map<string, any>([
        [`bulk:${ID1}`, { eligible: true, trackingId: "t1" }],
        [`shop:${ID2}`, { eligible: false, reason: "too_soon", trackingId: "t2" }],
      ]),
    )
    const res = await call({
      action: "report-eligibility",
      refs: [
        { orderType: "bulk", orderId: ID1 },
        { orderType: "shop", orderId: ID2 },
      ],
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      verdicts: {
        [`bulk:${ID1}`]: { eligible: true },
        [`shop:${ID2}`]: { eligible: false, reason: "too_soon" },
      },
    })
    expect(loadReportVerdicts.mock.calls[0][2]).toBe("admin")
  })

  it("report-eligibility rejects 201 refs and bad refs", async () => {
    const many = Array.from({ length: 201 }, () => ({ orderType: "bulk", orderId: ID1 }))
    expect((await call({ action: "report-eligibility", refs: many })).status).toBe(400)
    expect((await call({ action: "report-eligibility", refs: [{ orderType: "nope", orderId: ID1 }] })).status).toBe(400)
    expect((await call({ action: "report-eligibility", refs: "x" })).status).toBe(400)
    expect(loadReportVerdicts).not.toHaveBeenCalled()
  })

  it("report-order validates the ref", async () => {
    expect((await call({ action: "report-order", ref: { orderType: "weird", orderId: ID1 } })).status).toBe(400)
    expect((await call({ action: "report-order", ref: { orderType: "bulk", orderId: "123" } })).status).toBe(400)
    expect((await call({ action: "report-order" })).status).toBe(400)
    expect(fileForOrder).not.toHaveBeenCalled()
  })

  it("report-order forwards args and passes the result status through", async () => {
    fileForOrder.mockResolvedValue({ ok: true, reportReference: "R1", trackingId: "t1" })
    const ok = await call(bodies["report-order"])
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ ok: true, reportReference: "R1", trackingId: "t1" })
    expect(fileForOrder).toHaveBeenCalledWith({
      ref: { orderType: "bulk", orderId: ID1 },
      actor: "admin",
      actorUserId: "admin-1",
    })

    fileForOrder.mockResolvedValue({ ok: false, status: 400, reason: "too_soon", error: "wait" })
    const blocked = await call(bodies["report-order"])
    expect(blocked.status).toBe(400)
    expect((await blocked.json()).error).toBe("wait")
  })

  it("report-order returns 502 when filing throws", async () => {
    fileForOrder.mockRejectedValue(new Error("boom"))
    const res = await call(bodies["report-order"])
    expect(res.status).toBe(502)
    expect(typeof (await res.json()).error).toBe("string")
  })

  it("report-order needs an identified admin", async () => {
    verifyAdminAccess.mockResolvedValue({ isAdmin: true, userId: null, errorResponse: null })
    expect((await call(bodies["report-order"])).status).toBe(400)
    expect(fileForOrder).not.toHaveBeenCalled()
  })

  it("report-orders forwards refs; 51 refs is 400", async () => {
    fileForOrders.mockResolvedValue([{ key: `bulk:${ID1}`, ok: true, reportReference: "R", trackingId: "t" }])
    const res = await call(bodies["report-orders"])
    expect(res.status).toBe(200)
    expect((await res.json()).results).toHaveLength(1)
    expect(fileForOrders).toHaveBeenCalledWith({
      refs: [{ orderType: "bulk", orderId: ID1 }],
      actor: "admin",
      actorUserId: "admin-1",
    })

    fileForOrders.mockClear()
    const many = Array.from({ length: 51 }, () => ({ orderType: "bulk", orderId: ID1 }))
    expect((await call({ action: "report-orders", refs: many })).status).toBe(400)
    expect(fileForOrders).not.toHaveBeenCalled()
  })

  it("report-orders returns 502 when the batch throws", async () => {
    fileForOrders.mockRejectedValue(new Error("boom"))
    expect((await call(bodies["report-orders"])).status).toBe(502)
  })

  it("report-requests lists all shops", async () => {
    listPendingRequests.mockResolvedValue([{ id: REQ }])
    const res = await call(bodies["report-requests"])
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ requests: [{ id: REQ }] })
    expect(listPendingRequests).toHaveBeenCalledWith({})
  })

  it("decide-request validates input and passes the outcome status through", async () => {
    expect((await call({ action: "decide-request", requestId: "x", decision: "confirm" })).status).toBe(400)
    expect((await call({ action: "decide-request", requestId: REQ, decision: "maybe" })).status).toBe(400)
    expect(decideRequest).not.toHaveBeenCalled()

    decideRequest.mockResolvedValue({ ok: true, reportReference: "R9" })
    const ok = await call(bodies["decide-request"])
    expect(ok.status).toBe(200)
    expect(await ok.json()).toEqual({ success: true, reportReference: "R9" })
    expect(decideRequest).toHaveBeenCalledWith({
      requestId: REQ,
      decision: "confirm",
      actor: "admin",
      actorUserId: "admin-1",
    })

    decideRequest.mockResolvedValue({ ok: false, status: 400, error: "ineligible" })
    const bad = await call(bodies["decide-request"])
    expect(bad.status).toBe(400)
    expect((await bad.json()).error).toBe("ineligible")
  })
})
