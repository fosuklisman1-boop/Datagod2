import { describe, expect, it } from "vitest"
import { ownerCopy, OWNER_COPY } from "./owner-copy"

describe("ownerCopy", () => {
  it.each(["not_kuntanii", "not_completed", "order_not_completed", "too_soon", "no_attempt"])("%s -> can't be reported (400)", (reason) => {
    expect(ownerCopy({ ok: false, status: 400, reason })).toEqual({ status: 400, message: "This order can't be reported." })
  })
  it.each(["already_reported", "report_open"])("%s -> Already reported (400)", (reason) => {
    expect(ownerCopy({ ok: false, status: 400, reason })).toEqual({ status: 400, message: "Already reported." })
  })
  it("filing_failed maps to a 502 retry message whatever the supplier status was", () => {
    for (const status of [400, 401, 429, 500, 503]) {
      expect(ownerCopy({ ok: false, status, reason: "filing_failed" })).toEqual({
        status: 502,
        message: "Could not file the report. Please try again later.",
      })
    }
  })
  it("an unknown or missing reason is treated as a failed filing", () => {
    expect(ownerCopy({ ok: false, status: 400, reason: "brand_new" }).message).toBe(OWNER_COPY.retry)
    expect(ownerCopy({ ok: false, status: 500 }).status).toBe(502)
  })
  it("success -> Reported.", () => {
    expect(ownerCopy({ ok: true })).toEqual({ status: 200, message: "Reported." })
  })
  it("no copy names the supplier", () => {
    for (const m of Object.values(OWNER_COPY)) expect(m).not.toMatch(/kuntanii/i)
  })
})
