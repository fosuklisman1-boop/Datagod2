import { describe, expect, it } from "vitest"
import { completedOrderIds, verdictFor, isReported, reportFailureMessage } from "./owner-ui"

describe("completedOrderIds", () => {
  it("keeps only completed data orders, deduped", () => {
    const orders = [
      { id: "a", type: "data", status: "completed" },
      { id: "b", type: "data", status: "pending" },
      { id: "c", type: "airtime", status: "completed" },
      { id: "a", type: "data", status: "completed" },
      { id: "d", type: "data", status: "failed" },
    ]
    expect(completedOrderIds(orders)).toEqual(["a"])
  })
  it("returns [] for empty input", () => {
    expect(completedOrderIds([])).toEqual([])
  })
})

describe("verdictFor", () => {
  it("reads the plain order id key the route returns", () => {
    expect(verdictFor({ x1: { eligible: true } }, "x1")).toEqual({ eligible: true })
  })
  it("also accepts a shop:<id> key", () => {
    expect(verdictFor({ "shop:x1": { eligible: false, reported: false } }, "x1")).toEqual({ eligible: false, reported: false })
  })
  it("returns undefined when absent", () => {
    expect(verdictFor({}, "x1")).toBeUndefined()
  })
})

describe("isReported", () => {
  it("is true only when the route says reported", () => {
    expect(isReported({ eligible: false, reported: true })).toBe(true)
  })
  it("is false otherwise", () => {
    expect(isReported({ eligible: true })).toBe(false)
    expect(isReported({ eligible: true, reported: false })).toBe(false)
    expect(isReported({ eligible: false, reported: false })).toBe(false)
    expect(isReported({ eligible: false })).toBe(false)
    expect(isReported(undefined)).toBe(false)
  })
})

describe("reportFailureMessage", () => {
  it("prefers the server error", () => {
    expect(reportFailureMessage({ error: "Too many requests" }, 429)).toBe("Too many requests")
  })
  it("falls back by status", () => {
    expect(reportFailureMessage({}, 429)).toMatch(/slow down/i)
    expect(reportFailureMessage(null, 500)).toMatch(/try again/i)
  })
})
