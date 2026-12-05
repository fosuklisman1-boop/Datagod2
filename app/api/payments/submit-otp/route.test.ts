import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

// Hubtel never returns send_otp, so the web modal never posts a Hubtel reference here. This pins the server side too:
// a Hubtel payment's reference can't reach Paystack's submit_otp, and can't fail its order or payment row.

const h = vi.hoisted(() => {
  const state = {
    payment: null as { payment_method?: string; order_id?: string | null; status?: string } | null,
    updates: [] as { table: string; patch: any; filters: any[][] }[],
    // Other pending wallet_payments rows returned by a list query (select ... limit) for the same order.
    otherPending: [] as { reference: string }[],
  }
  const chain = (table: string) => {
    const c: any = {}
    let patch: any = null
    const filters: any[][] = []
    c.select = () => c
    for (const m of ["eq", "in", "not", "neq", "or"]) c[m] = (...a: any[]) => (filters.push([m, ...a]), c)
    c.maybeSingle = async () => ({ data: table === "wallet_payments" ? state.payment : null, error: null })
    c.update = (p: any) => (patch = p, c)
    c.limit = () => c
    c.then = (res: any, rej: any) => {
      if (patch) state.updates.push({ table, patch, filters })
      const data = !patch && table === "wallet_payments" ? state.otherPending : null
      return Promise.resolve({ data, error: null }).then(res, rej)
    }
    return c
  }
  return { state, fake: { from: chain } }
})

vi.mock("@supabase/supabase-js", () => ({ createClient: () => h.fake }))
const submitOtp = vi.fn(async (_r: string, _o: string) => ({ status: "success" }))
const throwing = { on: false }
vi.mock("@/lib/paystack", () => ({
  submitOtp: (r: string, o: string) => (throwing.on ? Promise.reject(new Error("timeout")) : submitOtp(r, o)),
}))
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => ({ allowed: true, resetAt: Date.now() }) }))

import { POST } from "./route"

const post = (body: Record<string, unknown>) =>
  POST(new NextRequest("http://x/api/payments/submit-otp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }))

beforeEach(() => {
  h.state.payment = null
  h.state.updates = []
  h.state.otherPending = []
  throwing.on = false
  submitOtp.mockReset()
  submitOtp.mockImplementation(async () => ({ status: "success" }))
})

describe("payments/submit-otp", () => {
  it("a Hubtel payment's reference is refused: Paystack not called, nothing marked failed", async () => {
    h.state.payment = { payment_method: "hubtel" }
    const res = await post({ reference: "WALLET-1-ABCD", otp: "123456", orderId: "o1", orderType: "data" })
    expect(res.status).toBe(400)
    expect((await res.json()).success).toBe(false)
    expect(submitOtp).not.toHaveBeenCalled()
    expect(h.state.updates).toHaveLength(0)
  })

  it("a Paystack payment's reference goes to Paystack as today", async () => {
    h.state.payment = { payment_method: "paystack" }
    const res = await post({ reference: "WALLET-1-ABCD", otp: "123456" })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true, status: "success" })
    expect(submitOtp).toHaveBeenCalledWith("WALLET-1-ABCD", "123456")
  })

  it("no payment row found: unchanged, goes to Paystack", async () => {
    await post({ reference: "WALLET-1-ABCD", otp: "123456" })
    expect(submitOtp).toHaveBeenCalledTimes(1)
  })
})

// Security audit 2026-12-02 (HIGH): a rejected code used to fail whatever orderId the body named. Order ids leak
// through the public order search, so anyone could fail (or flip a paid) order with their own bad-OTP request.
describe("payments/submit-otp: a rejected code only fails the order tied to this reference", () => {
  const orderUpdates = () => h.state.updates.filter((u) => u.table !== "wallet_payments")

  beforeEach(() => submitOtp.mockImplementation(async () => ({ status: "failed" })))

  it("orderId that belongs to a different payment: the order is not touched", async () => {
    h.state.payment = { payment_method: "paystack", order_id: "my-order", status: "pending" }
    await post({ reference: "REF-MINE", otp: "000000", orderId: "victim-order", orderType: "data" })
    expect(orderUpdates()).toHaveLength(0)
  })

  it("no payment row for the reference: the order is not touched", async () => {
    h.state.payment = null
    await post({ reference: "REF-UNKNOWN", otp: "000000", orderId: "victim-order", orderType: "airtime" })
    expect(orderUpdates()).toHaveLength(0)
  })

  it("payment already completed: the order is not touched", async () => {
    h.state.payment = { payment_method: "paystack", order_id: "o1", status: "completed" }
    await post({ reference: "REF-1", otp: "000000", orderId: "o1", orderType: "data" })
    expect(orderUpdates()).toHaveLength(0)
  })

  it("a thrown submit (network error) follows the same rule", async () => {
    throwing.on = true
    h.state.payment = { payment_method: "paystack", order_id: "my-order", status: "pending" }
    await post({ reference: "REF-MINE", otp: "000000", orderId: "victim-order", orderType: "data" })
    expect(orderUpdates()).toHaveLength(0)
  })

  it("the matching pending payment: its order is failed, never a paid/completed row", async () => {
    h.state.payment = { payment_method: "paystack", order_id: "o1", status: "pending" }
    await post({ reference: "REF-1", otp: "000000", orderId: "o1", orderType: "data" })
    const u = orderUpdates()
    expect(u).toHaveLength(1)
    expect(u[0].table).toBe("shop_orders")
    expect(u[0].filters).toContainEqual(["eq", "id", "o1"])
    expect(u[0].filters).toContainEqual(["or", "payment_status.is.null,payment_status.not.in.(completed,paid,refunded)"])
  })

  it("another pending payment exists for the same order (e.g. the real buyer's): the order is not touched", async () => {
    h.state.payment = { payment_method: "paystack", order_id: "o1", status: "pending" }
    h.state.otherPending = [{ reference: "REF-BUYER" }]
    await post({ reference: "REF-ATTACKER", otp: "000000", orderId: "o1", orderType: "data" })
    expect(orderUpdates()).toHaveLength(0)
  })

  it("no orderId: only a still-pending payment row is failed", async () => {
    h.state.payment = { payment_method: "paystack", order_id: null, status: "pending" }
    await post({ reference: "REF-1", otp: "000000" })
    const u = h.state.updates.filter((x) => x.table === "wallet_payments")
    expect(u).toHaveLength(1)
    expect(u[0].filters).toContainEqual(["eq", "status", "pending"])
  })
})
