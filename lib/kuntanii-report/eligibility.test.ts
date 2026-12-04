import { describe, it, expect } from "vitest"
import { judgeReport, loadReportVerdicts, refKey, REPORT_WAIT_MS } from "./eligibility"
import { makeFakeDb } from "@/lib/order-queue/fake-db.test-helper"

const now = new Date("2026-12-04T12:00:00.000Z")
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString()
const tr = (over: Record<string, any> = {}) => ({
  id: "t1",
  provider: "kuntanii",
  status: "completed",
  updated_at: ago(60 * 60 * 1000),
  ...over,
})
const base = { tracking: tr(), orderStatus: "completed", reports: [], actor: "owner" as const, now }

describe("judgeReport", () => {
  it("no tracking -> no_attempt", () => {
    expect(judgeReport({ ...base, tracking: null })).toEqual({ eligible: false, reason: "no_attempt" })
  })
  it("other provider -> not_kuntanii", () => {
    expect(judgeReport({ ...base, tracking: tr({ provider: "agentportalgh" }) })).toMatchObject({ eligible: false, reason: "not_kuntanii", trackingId: "t1" })
  })
  it("failed/reversed tracking -> not_completed", () => {
    for (const status of ["failed", "reversed"]) {
      expect(judgeReport({ ...base, tracking: tr({ status }) })).toMatchObject({ eligible: false, reason: "not_completed" })
    }
  })
  it("order reversed -> order_not_completed", () => {
    expect(judgeReport({ ...base, orderStatus: "reversed" })).toMatchObject({ eligible: false, reason: "order_not_completed" })
  })
  it("14 min -> too_soon, 15 min -> eligible", () => {
    expect(judgeReport({ ...base, tracking: tr({ updated_at: ago(14 * 60 * 1000) }) })).toMatchObject({ eligible: false, reason: "too_soon" })
    expect(judgeReport({ ...base, tracking: tr({ updated_at: ago(REPORT_WAIT_MS) }) })).toEqual({ eligible: true, trackingId: "t1" })
  })
  it("owner with resolved report -> already_reported", () => {
    expect(judgeReport({ ...base, reports: [{ id: "r1", dispute_status: "resolved" }] })).toMatchObject({ eligible: false, reason: "already_reported", reportId: "r1" })
  })
  it("admin: resolved ok, open/escalated -> report_open", () => {
    const a = { ...base, actor: "admin" as const }
    expect(judgeReport({ ...a, reports: [{ id: "r1", dispute_status: "resolved" }] })).toEqual({ eligible: true, trackingId: "t1" })
    expect(judgeReport({ ...a, reports: [{ id: "r2", dispute_status: "open" }] })).toMatchObject({ eligible: false, reason: "report_open", reportId: "r2" })
    expect(judgeReport({ ...a, reports: [{ id: "r3", dispute_status: "escalated" }] })).toMatchObject({ reason: "report_open" })
  })
  it("all good", () => {
    expect(judgeReport(base)).toEqual({ eligible: true, trackingId: "t1" })
  })
  it("refKey", () => expect(refKey({ orderType: "shop", orderId: "x" })).toBe("shop:x"))
})

const old = ago(60 * 60 * 1000)
describe("loadReportVerdicts", () => {
  it("uses newest non-abandoned tracking row", async () => {
    const db = makeFakeDb({
      mtn_fulfillment_tracking: [
        { id: "t-old", provider: "kuntanii", status: "completed", order_type: "bulk", order_id: "o1", created_at: "2026-12-04T08:00:00Z", updated_at: old },
        { id: "t-new", provider: "agentportalgh", status: "failed", order_type: "bulk", order_id: "o1", created_at: "2026-12-04T09:00:00Z", updated_at: old },
        { id: "t-ab", provider: "kuntanii", status: "abandoned", order_type: "bulk", order_id: "o1", created_at: "2026-12-04T10:00:00Z", updated_at: old },
      ],
      orders: [{ id: "o1", status: "completed" }],
    })
    const m = await loadReportVerdicts(db as any, [{ orderType: "bulk", orderId: "o1" }], "owner", now)
    expect(m.get("bulk:o1")).toMatchObject({ eligible: false, reason: "not_kuntanii" })
  })

  it("matches shop by shop_order_id, reads per-type status, others by type+order_id, api by api_order_id", async () => {
    const db = makeFakeDb({
      mtn_fulfillment_tracking: [
        { id: "ts", provider: "kuntanii", status: "completed", order_type: "shop", order_id: "x", shop_order_id: "s1", created_at: "2026-12-04T08:00:00Z", updated_at: old },
        { id: "tu", provider: "kuntanii", status: "completed", order_type: "ussd", order_id: "u1", created_at: "2026-12-04T08:00:00Z", updated_at: old },
        { id: "ta", provider: "kuntanii", status: "completed", order_type: "api", order_id: "zzz", api_order_id: "a1", created_at: "2026-12-04T08:00:00Z", updated_at: old },
        { id: "tb", provider: "kuntanii", status: "completed", order_type: "ussd", order_id: "s1", created_at: "2026-12-04T08:00:00Z", updated_at: old },
      ],
      shop_orders: [{ id: "s1", order_status: "reversed" }],
      ussd_orders: [{ id: "u1", order_status: "completed" }],
      api_orders: [{ id: "a1", status: "completed" }],
      kuntanii_not_received_reports: [{ id: "r1", tracking_id: "tu", dispute_status: "open" }],
    })
    const m = await loadReportVerdicts(
      db as any,
      [
        { orderType: "shop", orderId: "s1" },
        { orderType: "ussd", orderId: "u1" },
        { orderType: "api", orderId: "a1" },
      ],
      "admin",
      now,
    )
    expect(m.get("shop:s1")).toMatchObject({ reason: "order_not_completed", trackingId: "ts" })
    expect(m.get("ussd:u1")).toMatchObject({ reason: "report_open", reportId: "r1" })
    expect(m.get("api:a1")).toEqual({ eligible: true, trackingId: "ta" })
  })

  it("missing tracking -> no_attempt; chunks 450 refs", async () => {
    const db = makeFakeDb({})
    const refs = Array.from({ length: 450 }, (_, i) => ({ orderType: "bulk" as const, orderId: `o${i}` }))
    const m = await loadReportVerdicts(db as any, refs, "buyer", now)
    expect(m.size).toBe(450)
    expect(m.get("bulk:o0")).toEqual({ eligible: false, reason: "no_attempt" })
    const inCalls = db.calls.filter((c) => c.table === "mtn_fulfillment_tracking" && c.filters.some((f) => f.op === "in"))
    expect(inCalls.length).toBeGreaterThanOrEqual(3)
  })
})
