import { describe, it, expect, vi } from "vitest"
import { fileForOrder, fileForOrders, REPORT_DESCRIPTION, REASON } from "./file-for-order"
import { makeFakeDb } from "@/lib/order-queue/fake-db.test-helper"

const now = new Date("2026-12-04T12:00:00.000Z")
const old = new Date(now.getTime() - 60 * 60 * 1000).toISOString()

function dbWith(trackingStatus = "completed", orderIds = ["o1"]) {
  return makeFakeDb({
    mtn_fulfillment_tracking: orderIds.map((id, i) => ({
      id: `t-${id}`,
      provider: "kuntanii",
      status: trackingStatus,
      order_type: "bulk",
      order_id: id,
      created_at: `2026-12-04T08:0${i}:00Z`,
      updated_at: old,
    })),
    orders: orderIds.map((id) => ({ id, status: "completed" })),
    kuntanii_not_received_reports: [],
  }) as any
}
const ref = (id = "o1") => ({ orderType: "bulk" as const, orderId: id })

describe("fileForOrder", () => {
  it("ineligible -> 400 with reason, file never called", async () => {
    const file = vi.fn()
    const r = await fileForOrder({ ref: ref(), actor: "owner", actorUserId: "u1" }, { db: dbWith("failed"), file, now })
    expect(r).toMatchObject({ ok: false, status: 400, reason: "not_completed" })
    expect(file).not.toHaveBeenCalled()
  })

  it("reversed tracking -> not_completed, no file call", async () => {
    const file = vi.fn()
    const r = await fileForOrder({ ref: ref(), actor: "admin", actorUserId: "a1" }, { db: dbWith("reversed"), file, now })
    expect(r).toMatchObject({ ok: false, reason: "not_completed" })
    expect(file).not.toHaveBeenCalled()
  })

  it("owner files with raisedBy and SHOP_OWNER", async () => {
    const file = vi.fn().mockResolvedValue({ ok: true, reportReference: "REF1" })
    const r = await fileForOrder({ ref: ref(), actor: "owner", actorUserId: "u1" }, { db: dbWith(), file, now })
    expect(r).toEqual({ ok: true, reportReference: "REF1", trackingId: "t-o1" })
    expect(file).toHaveBeenCalledTimes(1)
    expect(file).toHaveBeenCalledWith({ trackingId: "t-o1", reasonCode: "SHOP_OWNER", description: REPORT_DESCRIPTION, raisedBy: "u1" })
  })

  it("admin files with adminUserId and ADMIN_ORDER_PAGE", async () => {
    const file = vi.fn().mockResolvedValue({ ok: true, reportReference: "REF2" })
    await fileForOrder({ ref: ref(), actor: "admin", actorUserId: "a1" }, { db: dbWith(), file, now })
    expect(file).toHaveBeenCalledWith({ trackingId: "t-o1", reasonCode: REASON.admin, description: REPORT_DESCRIPTION, adminUserId: "a1" })
  })

  it("reasonActor buyer picks BUYER_REQUEST while owner confirms", async () => {
    const file = vi.fn().mockResolvedValue({ ok: true, reportReference: "REF3" })
    await fileForOrder({ ref: ref(), actor: "owner", actorUserId: "u1", reasonActor: "buyer" }, { db: dbWith(), file, now })
    expect(file.mock.calls[0][0]).toMatchObject({ reasonCode: "BUYER_REQUEST", raisedBy: "u1" })
  })

  it("409 passes through, no retry", async () => {
    const file = vi.fn().mockResolvedValue({ ok: false, status: 409, error: "already open" })
    const r = await fileForOrder({ ref: ref(), actor: "admin", actorUserId: "a1" }, { db: dbWith(), file, now })
    expect(r).toEqual({ ok: false, status: 409, reason: "filing_failed", error: "already open" })
    expect(file).toHaveBeenCalledTimes(1)
  })

  it("persisted:false -> ok with warning", async () => {
    const file = vi.fn().mockResolvedValue({ ok: true, reportReference: "REF4", persisted: false })
    const r = await fileForOrder({ ref: ref(), actor: "admin", actorUserId: "a1" }, { db: dbWith(), file, now })
    expect(r).toMatchObject({ ok: true, reportReference: "REF4", trackingId: "t-o1" })
    expect((r as any).warning).toBeTruthy()
  })
})

describe("fileForOrders", () => {
  it("throws RangeError over 50 refs", async () => {
    const refs = Array.from({ length: 51 }, (_, i) => ref(`o${i}`))
    await expect(fileForOrders({ refs, actor: "admin", actorUserId: "a1" }, { db: dbWith(), file: vi.fn(), now })).rejects.toThrow(RangeError)
  })

  it("a throwing filing is logged with the ref key only, and becomes a 502 result", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {})
    const file = vi.fn().mockRejectedValue(new Error("boom"))
    const res = await fileForOrders({ refs: [ref("o1")], actor: "admin", actorUserId: "a1" }, { db: dbWith(), file, now })
    expect(res[0]).toMatchObject({ key: "bulk:o1", ok: false, status: 502, reason: "filing_failed" })
    expect(spy).toHaveBeenCalledWith("[kuntanii-report] bulk filing threw", "bulk:o1", "boom")
    spy.mockRestore()
  })

  it("files sequentially and keys results by refKey", async () => {
    const order: string[] = []
    let inflight = 0
    let maxInflight = 0
    const file = vi.fn(async (i: any) => {
      inflight++
      maxInflight = Math.max(maxInflight, inflight)
      order.push(i.trackingId)
      await new Promise((r) => setTimeout(r, 5))
      inflight--
      return { ok: true as const, reportReference: `R-${i.trackingId}` }
    })
    const res = await fileForOrders({ refs: [ref("o1"), ref("o2"), ref("o3")], actor: "admin", actorUserId: "a1" }, { db: dbWith("completed", ["o1", "o2", "o3"]), file, now })
    expect(order).toEqual(["t-o1", "t-o2", "t-o3"])
    expect(maxInflight).toBe(1)
    expect(res.map((r) => r.key)).toEqual(["bulk:o1", "bulk:o2", "bulk:o3"])
    expect(res.every((r) => r.ok)).toBe(true)
  })
})
