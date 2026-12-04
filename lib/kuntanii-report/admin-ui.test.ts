import { describe, expect, it } from "vitest"
import { bulkDisabled, chunk, eligibleSelected, kuntaniiRefsForRows, summarizeBulk, MAX_BULK_REPORTS } from "./admin-ui"

const A = "11111111-1111-4111-8111-111111111111"
const B = "22222222-2222-4222-8222-222222222222"
const C = "33333333-3333-4333-8333-333333333333"

describe("kuntaniiRefsForRows", () => {
  it("keeps only kuntanii rows, case-insensitively, as typed refs", () => {
    const rows = [
      { id: A, type: "shop", lastProvider: "kuntanii" },
      { id: B, type: "bulk", lastProvider: "Kuntanii" },
      { id: C, type: "api", lastProvider: "hubnet" },
    ]
    expect(kuntaniiRefsForRows(rows)).toEqual([
      { orderType: "shop", orderId: A },
      { orderType: "bulk", orderId: B },
    ])
  })
  it("skips rows with no provider or an unknown type", () => {
    expect(
      kuntaniiRefsForRows([
        { id: A, type: "shop", lastProvider: null },
        { id: B, type: null, lastProvider: "kuntanii" },
        { id: C, type: "weird", lastProvider: "kuntanii" },
      ]),
    ).toEqual([])
  })
})

describe("chunk", () => {
  it("splits into groups of n", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
    expect(chunk([], 3)).toEqual([])
  })
  it("rejects a non-positive size", () => {
    expect(() => chunk([1], 0)).toThrow()
  })
})

describe("eligibleSelected", () => {
  const rows = [
    { id: A, type: "shop", lastProvider: "kuntanii" },
    { id: B, type: "bulk", lastProvider: "kuntanii" },
    { id: C, type: "api", lastProvider: "hubnet" },
  ]
  it("returns only selected rows whose verdict is eligible", () => {
    const verdicts = {
      [`shop:${A}`]: { eligible: true },
      [`bulk:${B}`]: { eligible: false, reason: "too_soon" },
      [`api:${C}`]: { eligible: true },
    }
    expect(eligibleSelected(rows, verdicts)).toEqual([{ orderType: "shop", orderId: A }])
  })
  it("treats a missing verdict as not eligible", () => {
    expect(eligibleSelected(rows, {})).toEqual([])
  })
})

describe("bulkDisabled", () => {
  it("is disabled at 0 and above the cap", () => {
    expect(MAX_BULK_REPORTS).toBe(50)
    expect(bulkDisabled(0)).toBe(true)
    expect(bulkDisabled(1)).toBe(false)
    expect(bulkDisabled(50)).toBe(false)
    expect(bulkDisabled(51)).toBe(true)
  })
})

describe("summarizeBulk", () => {
  it("counts filed and lists failures", () => {
    const out = summarizeBulk([
      { key: `shop:${A}`, ok: true, reportReference: "R1", trackingId: "t" },
      { key: `bulk:${B}`, ok: false, status: 400, reason: "too_soon", error: "wait" },
    ])
    expect(out.filed).toBe(1)
    expect(out.failed).toEqual([{ key: `bulk:${B}`, reason: "too_soon", error: "wait" }])
  })
  it("handles an empty list", () => {
    expect(summarizeBulk([])).toEqual({ filed: 0, failed: [] })
  })
})
