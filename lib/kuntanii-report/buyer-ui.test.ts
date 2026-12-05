import { describe, it, expect } from "vitest"
import { buyerReportState, outcomeFromResponse, REPORT_COPY } from "./buyer-ui"

describe("buyerReportState", () => {
  it("hides the button when the order cannot be reported", () => {
    expect(buyerReportState({ can_report: false }, undefined)).toBe("hidden")
    expect(buyerReportState({}, undefined)).toBe("hidden")
    expect(buyerReportState({ can_report: undefined }, "busy")).toBe("hidden")
  })
  it("is ready when reportable and idle", () => {
    expect(buyerReportState({ can_report: true }, undefined)).toBe("ready")
    expect(buyerReportState({ can_report: true }, "idle")).toBe("ready")
  })
  it("reflects busy and reported local state", () => {
    expect(buyerReportState({ can_report: true }, "busy")).toBe("busy")
    expect(buyerReportState({ can_report: true }, "reported")).toBe("reported")
  })
})

describe("outcomeFromResponse", () => {
  it("maps 200 and 409 to reported", () => {
    expect(outcomeFromResponse(200, { requested: true })).toEqual({ kind: "reported" })
    expect(outcomeFromResponse(409, { error: "Already requested" })).toEqual({ kind: "reported" })
  })
  it("surfaces the server error text otherwise", () => {
    expect(outcomeFromResponse(429, { error: "Too many requests" })).toEqual({ kind: "error", message: "Too many requests" })
    expect(outcomeFromResponse(404, { error: "Order not found" })).toEqual({ kind: "error", message: "Order not found" })
  })
  it("falls back to a generic message when the body has no error", () => {
    const generic = { kind: "error", message: "Something went wrong, please try again" }
    expect(outcomeFromResponse(502, null)).toEqual(generic)
    expect(outcomeFromResponse(500, {})).toEqual(generic)
    expect(outcomeFromResponse(400, { error: "" })).toEqual(generic)
  })
})

describe("copy", () => {
  it("never names the supplier", () => {
    const all = Object.values(REPORT_COPY).join(" ").toLowerCase()
    expect(all).not.toContain("kuntanii")
    expect(REPORT_COPY.button).toBe("Didn't receive it? Report")
    expect(REPORT_COPY.reported).toBe("Reported – the shop will check")
  })
})
