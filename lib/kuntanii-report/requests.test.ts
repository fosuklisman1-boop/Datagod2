import { describe, it, expect, vi } from "vitest"
import { makeFakeDb } from "@/lib/order-queue/fake-db.test-helper"
import { createBuyerRequest, decideRequest, last9, listPendingRequests } from "./requests"

const now = new Date("2026-12-04T12:00:00.000Z")
const old = new Date(now.getTime() - 60 * 60 * 1000).toISOString()

function mk(extra: Record<string, any[]> = {}) {
  return makeFakeDb({
    user_shops: [
      { id: "s1", subdomain: "alpha", shop_slug: "alpha-legacy", user_id: "u1" },
      { id: "s2", subdomain: "beta", shop_slug: "beta", user_id: "u2" },
    ],
    shop_orders: [
      { id: "o1", shop_id: "s1", customer_phone: "0241234567", reference_code: "R1", network: "MTN", volume_gb: 2, order_status: "completed" },
    ],
    mtn_fulfillment_tracking: [
      { id: "t1", provider: "kuntanii", status: "completed", order_type: "shop", shop_order_id: "o1", order_id: "o1", created_at: "2026-12-04T08:00:00Z", updated_at: old },
    ],
    kuntanii_not_received_reports: [],
    kuntanii_report_requests: [],
    ...extra,
  }) as any
}
const input = (o: Partial<{ shopSlug: string; phone: string; shopOrderId: string }> = {}) => ({
  shopSlug: "alpha", phone: "0241234567", shopOrderId: "o1", ...o,
})
const pendingReq = (o: Record<string, any> = {}) => ({
  id: "q1", shop_order_id: "o1", tracking_id: "t1", phone_last4: "4567", status: "pending", created_at: "2026-12-04T11:00:00Z", ...o,
})

describe("last9", () => {
  it("keeps the last 9 digits", () => {
    expect(last9("+233241234567")).toBe("241234567")
    expect(last9("0241234567")).toBe("241234567")
  })
})

describe("createBuyerRequest", () => {
  it("404 when the order belongs to another shop", async () => {
    const r = await createBuyerRequest(input({ shopSlug: "beta" }), { db: mk(), now })
    expect(r).toMatchObject({ ok: false, status: 404 })
  })
  it("matches by legacy shop_slug too", async () => {
    const r = await createBuyerRequest(input({ shopSlug: "alpha-legacy" }), { db: mk(), now })
    expect(r.ok).toBe(true)
  })
  it("404 when the phone differs", async () => {
    const r = await createBuyerRequest(input({ phone: "0241234568" }), { db: mk(), now })
    expect(r).toMatchObject({ ok: false, status: 404 })
  })
  it.each(["+233241234567", "233241234567", "0241234567"])("accepts phone format %s", async (phone) => {
    const r = await createBuyerRequest(input({ phone }), { db: mk(), now })
    expect(r.ok).toBe(true)
  })
  it("400 when the buyer verdict is ineligible, no supplier wording", async () => {
    const db = mk({ shop_orders: [{ id: "o1", shop_id: "s1", customer_phone: "0241234567", order_status: "pending" }] })
    const r = await createBuyerRequest(input(), { db, now })
    expect(r).toMatchObject({ ok: false, status: 400 })
    expect((r as any).error).not.toMatch(/kuntanii|t1/i)
    expect(db.tables.kuntanii_report_requests).toHaveLength(0)
  })
  it("inserts only last4, never the full phone", async () => {
    const db = mk()
    const r = await createBuyerRequest(input(), { db, now })
    expect(r).toEqual({ ok: true })
    expect(db.tables.kuntanii_report_requests).toEqual([
      expect.objectContaining({ shop_order_id: "o1", tracking_id: "t1", phone_last4: "4567" }),
    ])
    expect(JSON.stringify(db.tables.kuntanii_report_requests)).not.toContain("241234567")
  })
  it("23505 -> 409 Already requested", async () => {
    const db = mk()
    db.failInsert = () => ({ code: "23505", message: "dup" })
    const r = await createBuyerRequest(input(), { db, now })
    expect(r).toEqual({ ok: false, status: 409, error: "Already requested" })
  })
})

describe("listPendingRequests", () => {
  it("lists pending only, filtered by shop", async () => {
    const db = mk({ kuntanii_report_requests: [pendingReq(), pendingReq({ id: "q2", status: "filed" })] })
    expect(await listPendingRequests({}, { db })).toEqual([
      { id: "q1", shopOrderId: "o1", referenceCode: "R1", network: "MTN", volumeGb: 2, phoneLast4: "4567", createdAt: "2026-12-04T11:00:00Z" },
    ])
    expect(await listPendingRequests({ shopId: "s1" }, { db })).toHaveLength(1)
    expect(await listPendingRequests({ shopId: "s2" }, { db })).toHaveLength(0)
  })
})

describe("decideRequest", () => {
  const base = { requestId: "q1", actorUserId: "u1" }
  it("owner of another shop -> 404", async () => {
    const db = mk({ kuntanii_report_requests: [pendingReq()] })
    const r = await decideRequest({ ...base, decision: "dismiss", actor: "owner", ownerShopId: "s2" }, { db, now })
    expect(r).toMatchObject({ ok: false, status: 404 })
    expect(db.tables.kuntanii_report_requests[0].status).toBe("pending")
  })
  it("non-pending -> 409", async () => {
    const db = mk({ kuntanii_report_requests: [pendingReq({ status: "filed" })] })
    const r = await decideRequest({ ...base, decision: "dismiss", actor: "admin" }, { db, now })
    expect(r).toMatchObject({ ok: false, status: 409 })
  })
  it("dismiss records decider", async () => {
    const db = mk({ kuntanii_report_requests: [pendingReq()] })
    const r = await decideRequest({ ...base, decision: "dismiss", actor: "owner", ownerShopId: "s1" }, { db, now })
    expect(r).toEqual({ ok: true })
    expect(db.tables.kuntanii_report_requests[0]).toMatchObject({ status: "dismissed", decided_by: "u1" })
    expect(db.tables.kuntanii_report_requests[0].decided_at).toBeTruthy()
  })
  it("confirm files with buyer reason then marks filed with report id", async () => {
    const db = mk({ kuntanii_report_requests: [pendingReq()] })
    const file = vi.fn().mockImplementation(async () => {
      db.tables.kuntanii_not_received_reports.push({ id: "rep1", tracking_id: "t1", dispute_status: "open", report_reference: "REF" })
      return { ok: true, reportReference: "REF" }
    })
    const r = await decideRequest({ ...base, decision: "confirm", actor: "owner", ownerShopId: "s1" }, { db, file, now })
    expect(r).toEqual({ ok: true, reportReference: "REF" })
    expect(file.mock.calls[0][0]).toMatchObject({ trackingId: "t1", reasonCode: "BUYER_REQUEST", raisedBy: "u1" })
    expect(db.tables.kuntanii_report_requests[0]).toMatchObject({ status: "filed", report_id: "rep1", decided_by: "u1" })
  })
  it("existing report for the tracking id -> filed with that id, no file call", async () => {
    const db = mk({
      kuntanii_report_requests: [pendingReq()],
      kuntanii_not_received_reports: [{ id: "rep9", tracking_id: "t1", dispute_status: "resolved", report_reference: "X" }],
    })
    const file = vi.fn()
    const r = await decideRequest({ ...base, decision: "confirm", actor: "admin" }, { db, file, now })
    expect(r.ok).toBe(true)
    expect(file).not.toHaveBeenCalled()
    expect(db.tables.kuntanii_report_requests[0]).toMatchObject({ status: "filed", report_id: "rep9" })
  })
  it("otherwise ineligible -> dismissed with reason", async () => {
    const db = mk({
      kuntanii_report_requests: [pendingReq()],
      mtn_fulfillment_tracking: [
        { id: "t1", provider: "kuntanii", status: "completed", order_type: "shop", shop_order_id: "o1", order_id: "o1", created_at: "2026-12-04T08:00:00Z", updated_at: now.toISOString() },
      ],
    })
    const file = vi.fn()
    const r = await decideRequest({ ...base, decision: "confirm", actor: "admin" }, { db, file, now })
    expect(r).toMatchObject({ ok: false, status: 400 })
    expect(file).not.toHaveBeenCalled()
    expect(db.tables.kuntanii_report_requests[0]).toMatchObject({ status: "dismissed", dismiss_reason: "too_soon" })
  })
  it("concurrent confirm: request ends filed, file called once, loser still ok", async () => {
    const db = mk({ kuntanii_report_requests: [pendingReq()] })
    let second: any
    const file = vi.fn().mockImplementation(async () => {
      db.tables.kuntanii_not_received_reports.push({ id: "repX", tracking_id: "t1", dispute_status: "open", report_reference: "REF" })
      // a second confirm lands while the first is still talking to the supplier
      second = await decideRequest({ ...base, decision: "confirm", actor: "admin" }, { db, file, now })
      return { ok: true, reportReference: "REF" }
    })
    const first = await decideRequest({ ...base, decision: "confirm", actor: "admin" }, { db, file, now })
    expect(second).toEqual({ ok: true })
    expect(first).toEqual({ ok: true, reportReference: "REF" })
    expect(file).toHaveBeenCalledTimes(1)
    expect(db.tables.kuntanii_report_requests[0]).toMatchObject({ status: "filed", report_id: "repX" })
  })
  it("listPendingRequests rejects an empty shopId", async () => {
    await expect(listPendingRequests({ shopId: "" }, { db: mk() })).rejects.toThrow()
  })
  // fileForOrder runs the eligibility loader (3rd lookup on reports is the re-lookup); the
  // Ruling 2 lookup (1st) is hidden so the request reaches fileForOrder and gets report_open.
  function hideReportLookups(db: any, hide: (n: number) => boolean) {
    const realFrom = db.from.bind(db)
    let n = 0
    db.from = (t: string) => {
      if (t === "kuntanii_not_received_reports" && hide(n++)) {
        const q: any = { select: () => q, eq: () => q, limit: () => q, then: (ok: any, bad: any) => Promise.resolve({ data: [], error: null }).then(ok, bad) }
        return q
      }
      return realFrom(t)
    }
  }
  it("report_open from the filing step -> re-lookup settles filed, never dismissed", async () => {
    const db = mk({
      kuntanii_report_requests: [pendingReq()],
      kuntanii_not_received_reports: [{ id: "repO", tracking_id: "t1", dispute_status: "open", report_reference: "R" }],
    })
    hideReportLookups(db, (n) => n === 0)
    const file = vi.fn()
    const r = await decideRequest({ ...base, decision: "confirm", actor: "admin" }, { db, file, now })
    expect(r).toEqual({ ok: true })
    expect(file).not.toHaveBeenCalled()
    expect(db.tables.kuntanii_report_requests[0]).toMatchObject({ status: "filed", report_id: "repO" })
    expect(db.tables.kuntanii_report_requests[0].dismiss_reason).toBeUndefined()
  })
  it("report_open with no report found on re-lookup -> stays pending", async () => {
    const db = mk({
      kuntanii_report_requests: [pendingReq()],
      kuntanii_not_received_reports: [{ id: "repO", tracking_id: "t1", dispute_status: "open", report_reference: "R" }],
    })
    // hide lookup 0 (Ruling 2) and 2 (re-lookup); the loader (1) still sees the open report
    hideReportLookups(db, (n) => n === 0 || n === 2)
    const r = await decideRequest({ ...base, decision: "confirm", actor: "admin" }, { db, file: vi.fn(), now })
    expect(r).toMatchObject({ ok: false, status: 400 })
    expect(db.tables.kuntanii_report_requests[0].status).toBe("pending")
  })
  it("supplier failure leaves request pending", async () => {
    const db = mk({ kuntanii_report_requests: [pendingReq()] })
    const file = vi.fn().mockResolvedValue({ ok: false, status: 409, error: "busy" })
    const r = await decideRequest({ ...base, decision: "confirm", actor: "admin" }, { db, file, now })
    expect(r).toMatchObject({ ok: false, status: 409 })
    expect(db.tables.kuntanii_report_requests[0].status).toBe("pending")
  })
  it("shop_orders lookup error -> 502, not a 404", async () => {
    const db = mk({ kuntanii_report_requests: [pendingReq()] })
    db.failSelect = (t: string) => (t === "shop_orders" ? { message: "relation shop_orders broke" } : null)
    const r = await decideRequest({ ...base, decision: "dismiss", actor: "admin" }, { db, now })
    expect(r).toMatchObject({ ok: false, status: 502 })
  })
  it("owner never sees supplier text from a failed filing", async () => {
    const db = mk({ kuntanii_report_requests: [pendingReq()] })
    const file = vi.fn().mockResolvedValue({ ok: false, status: 503, error: "Kuntanii API down: kuntanii_secret_table" })
    const r = await decideRequest({ ...base, decision: "confirm", actor: "owner", ownerShopId: "s1" }, { db, file, now })
    expect(r).toEqual({ ok: false, status: 502, error: "Could not file the report. Please try again later." })
  })
  it("owner block text is generic and never names the supplier", async () => {
    const db = mk({
      kuntanii_report_requests: [pendingReq()],
      mtn_fulfillment_tracking: [
        { id: "t1", provider: "kuntanii", status: "completed", order_type: "shop", shop_order_id: "o1", order_id: "o1", created_at: "2026-12-04T08:00:00Z", updated_at: now.toISOString() },
      ],
    })
    const r = await decideRequest({ ...base, decision: "confirm", actor: "owner", ownerShopId: "s1" }, { db, file: vi.fn(), now })
    expect(r).toEqual({ ok: false, status: 400, error: "This order can't be reported." })
  })
  it("owner thrown error hides the message; admin keeps it", async () => {
    const mkDb = () => mk({ kuntanii_report_requests: [pendingReq()] })
    const file = vi.fn().mockRejectedValue(new Error("insert into kuntanii_x failed"))
    const o = await decideRequest({ ...base, decision: "confirm", actor: "owner", ownerShopId: "s1" }, { db: mkDb(), file, now })
    expect(o).toEqual({ ok: false, status: 502, error: "Could not file the report. Please try again later." })
    const a = await decideRequest({ ...base, decision: "confirm", actor: "admin" }, { db: mkDb(), file, now })
    expect((a as any).error).toBe("insert into kuntanii_x failed")
  })
  it("thrown error -> 502, request unchanged", async () => {
    const db = mk({ kuntanii_report_requests: [pendingReq()] })
    const file = vi.fn().mockRejectedValue(new Error("boom"))
    const r = await decideRequest({ ...base, decision: "confirm", actor: "admin" }, { db, file, now })
    expect(r).toMatchObject({ ok: false, status: 502 })
    expect(db.tables.kuntanii_report_requests[0].status).toBe("pending")
  })
})
