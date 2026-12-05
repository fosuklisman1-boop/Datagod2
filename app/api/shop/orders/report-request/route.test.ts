import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  allowed: [true, true] as boolean[],
  limitCalls: [] as any[],
  outcome: { ok: true } as any,
  throws: false,
  calls: [] as any[],
}))

vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: async (...a: any[]) => {
    h.limitCalls.push(a.slice(1))
    return { allowed: h.allowed[h.limitCalls.length - 1] ?? true }
  },
}))
vi.mock("@/lib/kuntanii-report/requests", () => ({
  last9: (p: string) => p.replace(/\D/g, "").slice(-9),
  createBuyerRequest: async (i: any) => {
    h.calls.push(i)
    if (h.throws) throw new Error("x")
    return h.outcome
  },
}))

import { POST } from "./route"

const send = (body: unknown) => POST(new Request("http://x", { method: "POST", body: JSON.stringify(body) }) as any)
const OID = "11111111-1111-4111-8111-111111111111"
const valid = { shopSlug: "my-shop", phone: "0244123456", orderId: OID }

beforeEach(() => {
  Object.assign(h, { allowed: [true, true], limitCalls: [], outcome: { ok: true }, throws: false, calls: [] })
})

describe("POST /api/shop/orders/report-request", () => {
  it("forwards to createBuyerRequest and returns requested:true only", async () => {
    const res = await send(valid)
    expect(await res.json()).toEqual({ requested: true })
    expect(h.calls).toEqual([{ shopSlug: "my-shop", phone: "0244123456", shopOrderId: OID }])
  })
  it("404 'Order not found' for a non-UUID order id, nothing forwarded", async () => {
    const res = await send({ ...valid, orderId: "o1" })
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: "Order not found" })
    expect(h.calls).toEqual([])
  })
  it("uses a per-IP limit and a second per-number limit keyed by the last 9 digits", async () => {
    await send(valid)
    expect(h.limitCalls).toEqual([
      ["shop-report-request", 5, 60_000],
      ["shop-report-request-phone", 5, 60_000, "244123456"],
    ])
  })
  it("429 on the IP limit, nothing forwarded", async () => {
    h.allowed = [false]
    expect((await send(valid)).status).toBe(429)
    expect(h.calls).toEqual([])
  })
  it("429 on the phone limit, nothing forwarded", async () => {
    h.allowed = [true, false]
    expect((await send(valid)).status).toBe(429)
    expect(h.calls).toEqual([])
  })
  it.each([{}, { ...valid, phone: "123" }, { ...valid, orderId: "" }, { ...valid, shopSlug: 5 }])("400 for %j", async (b) => {
    expect((await send(b)).status).toBe(400)
    expect(h.calls).toEqual([])
  })
  it("passes the library's error and status through, without supplier names or ids", async () => {
    h.outcome = { ok: false, status: 400, error: "Already reported" }
    const res = await send(valid)
    expect(res.status).toBe(400)
    const text = await res.text()
    expect(text.toLowerCase()).not.toContain("kuntanii")
    expect(JSON.parse(text)).toEqual({ error: "Already reported" })
  })
  it("502 with a generic message when the library throws", async () => {
    h.throws = true
    const res = await send(valid)
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({ error: "Something went wrong, please try again" })
  })
})
