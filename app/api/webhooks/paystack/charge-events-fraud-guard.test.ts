// Fraud Guard R1 Task 7 on the live Paystack webhook:
// - capturing payment-channel details must never fail, delay or change a payment, even when its db write throws or errors;
// - a charge.dispute.* event is recorded after signature verification and answered 200.
import { beforeEach, describe, expect, it, vi } from "vitest"
import crypto from "crypto"

const h = vi.hoisted(() => {
  process.env.PAYSTACK_SECRET_KEY = "test-paystack-secret"
  type Row = Record<string, any>
  const tables: Record<string, Row[]> = {}
  const inserts: { table: string; rows: any }[] = []
  const state = { captureMode: "ok" as "ok" | "throw" | "error" }
  const fake: any = {
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = []
      let patch: Row | null = null
      const rows = () => (tables[table] ?? []).filter(r => filters.every(f => f(r)))
      const q: any = {
        select: () => q, order: () => q, limit: () => q, gte: () => q, lte: () => q, is: () => q, or: () => q,
        eq: (c: string, v: unknown) => { filters.push(r => r[c] === v); return q },
        neq: (c: string, v: unknown) => { filters.push(r => r[c] !== v); return q },
        in: (c: string, vs: unknown[]) => { filters.push(r => vs.includes(r[c])); return q },
        update: (p: Row) => {
          if (table === "wallet_payments" && "pay_channel" in p) {
            if (state.captureMode === "throw") throw new Error("capture db exploded")
            if (state.captureMode === "error") return { eq: async () => ({ error: { message: "column pay_channel does not exist" } }) }
          }
          patch = p
          return q
        },
        insert: (ins: any) => { inserts.push({ table, rows: ins }); return Promise.resolve({ error: null }) },
        maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
        single: async () => ({ data: rows()[0] ?? null, error: null }),
        then: (ok: any, ko: any) => {
          const hit = rows()
          if (patch) for (const r of hit) Object.assign(r, patch)
          return Promise.resolve({ data: hit.map(r => ({ id: r.id })), error: null }).then(ok, ko)
        },
      }
      return q
    },
  }
  const rpc = vi.fn(async (_name: string, _args?: any) => ({ data: null as any, error: null as any }))
  fake.rpc = rpc
  const raise = vi.fn(async (..._a: any[]) => true)
  return { tables, inserts, state, fake, rpc, raise }
})

vi.mock("@supabase/supabase-js", () => ({ createClient: () => h.fake }))
vi.mock("@/lib/security-alerts", () => ({ raiseSecurityAlert: h.raise }))
vi.mock("@/lib/sms-service", () => ({
  sendSMS: vi.fn(async () => {}),
  notifyAdmins: vi.fn(async () => {}),
  SMSTemplates: new Proxy({}, { get: () => () => "msg" }),
}))
vi.mock("@/lib/app-settings", () => ({ getJoinCommunityLink: vi.fn(async () => null) }))
vi.mock("@/lib/push-service", () => ({ sendPushToUser: vi.fn(async () => {}), notifyAdminsPush: vi.fn(async () => {}) }))
vi.mock("@/lib/internal-url", () => ({ getInternalBaseUrl: () => "http://localhost" }))
vi.mock("@/lib/results-checker-service", () => ({ notifyAdminsNewResultsCheckRequest: vi.fn(async () => {}) }))
vi.mock("@/lib/admin-actions/withdrawal-hook", () => ({ notifyWithdrawalCompleted: vi.fn(async () => {}) }))
vi.mock("@/lib/customer-tracking-service", () => ({
  customerTrackingService: { trackCustomer: vi.fn(async () => ({ customerId: null })) },
}))
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }))

import { NextRequest } from "next/server"
import { POST } from "./route"

const REF = "WALLET-1234567890-abc"

function send(body: object, secret = "test-paystack-secret") {
  const raw = JSON.stringify(body)
  const sig = crypto.createHmac("sha512", secret).update(raw).digest("hex")
  return POST(new NextRequest("http://x/api/webhooks/paystack", { method: "POST", body: raw, headers: { "x-paystack-signature": sig } }))
}

const cardCharge = {
  event: "charge.success",
  data: {
    id: 9, reference: REF, status: "success", amount: 10300, metadata: {}, gateway_response: "Successful", channel: "card",
    authorization: { card_type: "visa", bin: "408408", last4: "4081", country_code: "GH", bank: "TEST BANK", signature: "SIG_1", authorization_code: "AUTH_secret" },
  },
}

beforeEach(() => {
  for (const k of Object.keys(h.tables)) delete h.tables[k]
  h.inserts.length = 0
  h.state.captureMode = "ok"
  h.raise.mockClear()
  h.rpc.mockReset()
  h.rpc.mockImplementation(async () => ({ data: [{ new_balance: 100, already_processed: false }], error: null }))
  h.tables.wallet_payments = [{
    id: "wp1", reference: REF, user_id: "u1", order_id: null, shop_id: null, order_type: "wallet_topup", amount: 103, fee: 3, status: "pending",
  }]
  h.tables.users = [{ id: "u1", phone_number: null, first_name: "Ama" }]
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("payment details capture on a Paystack top-up", () => {
  it("stores the six fields and still credits", async () => {
    const res = await send(cardCharge)
    expect(res.status).toBe(200)
    const row = h.tables.wallet_payments[0]
    expect(row).toMatchObject({ status: "completed", pay_channel: "card", card_type: "visa", card_bin: "408408", card_country: "GH", card_bank: "TEST BANK", card_signature: "SIG_1" })
    expect(JSON.stringify(row)).not.toMatch(/4081"|AUTH_secret/)
    expect(h.rpc).toHaveBeenCalledWith("credit_wallet_safely", expect.objectContaining({ p_user_id: "u1", p_amount: 100 }))
  })

  it.each(["throw", "error"] as const)("a capture db that %s changes nothing: completed and credited as usual", async mode => {
    h.state.captureMode = mode
    const res = await send(cardCharge)
    expect(res.status).toBe(200)
    expect(h.tables.wallet_payments[0].status).toBe("completed")
    expect(h.tables.wallet_payments[0].amount_received).toBe(103)
    expect(h.tables.wallet_payments[0].pay_channel).toBeUndefined()
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.rpc).toHaveBeenCalledWith("credit_wallet_safely", expect.objectContaining({ p_user_id: "u1", p_amount: 100, p_reference_id: REF }))
  })

  it("a Hubtel-confirmed payment is not captured", async () => {
    const res = await send({ ...cardCharge, data: { ...cardCharge.data, metadata: { gateway: "hubtel" } } })
    expect(res.status).toBe(200)
    expect(h.tables.wallet_payments[0].pay_channel).toBeUndefined()
  })
})

describe("charge.dispute.* events", () => {
  const dispute = (event: string) => ({ event, data: { id: 55, status: "awaiting-merchant-feedback", transaction: { reference: REF, amount: 10300 } } })

  it("records, flags the payment, alerts on create and answers 200", async () => {
    const res = await send(dispute("charge.dispute.create"))
    expect(res.status).toBe(200)
    expect(h.inserts.find(i => i.table === "payment_disputes")?.rows).toMatchObject({ dispute_id: "55", reference: REF, event: "charge.dispute.create", amount: 103 })
    expect(h.rpc).toHaveBeenCalledWith("fraud_guard_record", expect.objectContaining({ p_rule: "C1", p_id: "wp1", p_user: "u1" }))
    expect(h.raise).toHaveBeenCalledWith(expect.objectContaining({ category: "payment_dispute", detail: { dispute_id: "55", reference: REF } }))
  })

  it("does not alert on resolve, and still answers 200", async () => {
    const res = await send(dispute("charge.dispute.resolve"))
    expect(res.status).toBe(200)
    expect(h.raise).not.toHaveBeenCalled()
  })

  it("a bad signature records nothing", async () => {
    const res = await send(dispute("charge.dispute.create"), "wrong-secret")
    expect(res.status).toBe(401)
    expect(h.inserts).toHaveLength(0)
  })
})
