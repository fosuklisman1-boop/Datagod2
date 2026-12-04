import { describe, expect, it, vi } from "vitest"
import { bulkDisabled, chunk, eligibleSelected, kuntaniiRefsForRows, reportInBatches, REPORT_BATCH_SIZE, summarizeBulk, MAX_BULK_REPORTS } from "./admin-ui"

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
    expect(out.failed).toEqual([{ key: `bulk:${B}`, reason: "too_soon", error: "wait", label: `bulk order ${B.slice(0, 8)}` }])
  })
  it("handles an empty list", () => {
    expect(summarizeBulk([])).toEqual({ filed: 0, failed: [] })
  })
  it("labels failures from the rows: phone last 4, never the full number or a uuid prefix", () => {
    const out = summarizeBulk(
      [
        { key: `bulk:${B}`, ok: false, reason: "too_soon", error: "wait" },
        { key: `shop:${A}`, ok: false, reason: "filing_failed", error: "down" },
      ],
      [
        { id: B, phoneNumber: "0241234567", network: "MTN", volumeGb: "2" },
        { id: C, phoneNumber: "0200000000", network: "MTN", volumeGb: "1" },
      ],
    )
    expect(out.failed[0].label).toBe("MTN 2GB to …4567")
    expect(out.failed[0].label).not.toContain("0241234567")
    // a failure whose row is not in the list falls back to a short reference, not the supplier-free uuid prefix alone
    expect(out.failed[1].label).toBe(`shop order ${A.slice(0, 8)}`)
  })
})

describe("reportInBatches", () => {
  const refs = Array.from({ length: 25 }, (_, i) => ({ orderType: "shop" as const, orderId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` }))
  const ok = (r: { orderType: string; orderId: string }) => ({ key: `${r.orderType}:${r.orderId}`, ok: true as const, reportReference: "R" })

  it("sends batches of 10, in order, and merges the results", async () => {
    const sizes: number[] = []
    const out = await reportInBatches(refs, async (batch) => {
      sizes.push(batch.length)
      return { ok: true, results: batch.map(ok) }
    })
    expect(REPORT_BATCH_SIZE).toBe(10)
    expect(sizes).toEqual([10, 10, 5])
    expect(out).toHaveLength(25)
    expect(out.every((r) => r.ok)).toBe(true)
  })
  it("a failed or throwing batch fails only its own refs and the rest still run", async () => {
    let n = 0
    const out = await reportInBatches(refs, async (batch) => {
      n++
      if (n === 1) return { ok: false, error: "Could not file the reports" }
      if (n === 2) throw new Error("network")
      return { ok: true, results: batch.map(ok) }
    })
    expect(out).toHaveLength(25)
    expect(out.slice(0, 10).every((r) => !r.ok)).toBe(true)
    expect(out.slice(10, 20).every((r) => !r.ok && r.reason === "filing_failed")).toBe(true)
    expect(out.slice(20).every((r) => r.ok)).toBe(true)
    expect((out[0] as any).error).toBe("Could not file the reports")
  })
  it("a batch that answers with too few results fails the unanswered refs", async () => {
    const out = await reportInBatches(refs.slice(0, 3), async (batch) => ({ ok: true, results: [ok(batch[0])] }))
    expect(out.map((r) => r.ok)).toEqual([true, false, false])
  })
  it("returns [] for no refs and never calls the sender", async () => {
    const send = vi.fn()
    expect(await reportInBatches([], send)).toEqual([])
    expect(send).not.toHaveBeenCalled()
  })
})
