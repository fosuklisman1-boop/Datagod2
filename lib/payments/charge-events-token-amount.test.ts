// Shop activation / token purchases found by their own paystack_reference must be paid in full before they activate.
import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => {
  type Row = Record<string, any>
  const tables: Record<string, Row[]> = {}
  const fake: any = {
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = []
      let patch: Row | null = null
      const rows = () => (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
      const q: any = {
        select: () => q, order: () => q, limit: () => q, is: () => q, neq: () => q, in: () => q,
        eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q },
        update: (p: Row) => { patch = p; return q },
        insert: () => q,
        maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
        single: async () => ({ data: rows()[0] ?? null, error: null }),
        then: (ok: any, ko: any) => {
          const hit = rows()
          if (patch) for (const r of hit) Object.assign(r, patch)
          return Promise.resolve({ data: hit.map((r) => ({ id: r.id })), error: null }).then(ok, ko)
        },
      }
      return q
    },
    rpc: vi.fn(async () => ({ data: null, error: null })),
  }
  return { tables, fake, notifyAdmins: vi.fn(async (..._a: any[]) => {}) }
})

vi.mock("@supabase/supabase-js", () => ({ createClient: () => h.fake }))
vi.mock("@/lib/sms-service", () => ({
  sendSMS: vi.fn(async () => {}),
  notifyAdmins: h.notifyAdmins,
  SMSTemplates: new Proxy({}, { get: () => () => "msg" }),
}))
vi.mock("@/lib/app-settings", () => ({ getJoinCommunityLink: vi.fn(async () => null) }))
vi.mock("@/lib/push-service", () => ({ sendPushToUser: vi.fn(async () => {}), notifyAdminsPush: vi.fn(async () => {}) }))
vi.mock("@/lib/internal-url", () => ({ getInternalBaseUrl: () => "http://localhost" }))
vi.mock("@/lib/results-checker-service", () => ({ notifyAdminsNewResultsCheckRequest: vi.fn(async () => {}) }))
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }))

import { handleChargeSuccess } from "@/lib/payments/charge-events"

const REF = "USSD-SHOP-1700000000000-ABCD1234"
const run = async (amountPesewas: number) => {
  const res = await handleChargeSuccess({ reference: REF, amount: amountPesewas, id: "tx-1" })
  return { status: res!.status, body: await res!.json() }
}
const seed = (over: Record<string, unknown> = {}) => {
  h.tables.ussd_shop_token_purchases = [{
    id: "p1", shop_code_id: "c1", shop_id: "s1", tokens_purchased: 0, amount_paid: 20, payment_status: "pending",
    is_activation: true, is_whatsapp_activation: false, paystack_reference: REF, ...over,
  }]
  h.tables.ussd_shop_codes = [{ id: "c1", status: "inactive", activation_fee_paid: false, whatsapp_activated: false }]
}
const purchase = () => h.tables.ussd_shop_token_purchases[0]
const code = () => h.tables.ussd_shop_codes[0]

beforeEach(() => {
  for (const k of Object.keys(h.tables)) delete h.tables[k]
  h.notifyAdmins.mockClear()
  h.fake.rpc.mockClear()
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("shop activation payment amount", () => {
  it("underpaid (GH₵0.10 for a GH₵20 fee): marked failed, not activated, admins told, 200 order_closed", async () => {
    seed()
    expect(await run(10)).toEqual({ status: 200, body: { received: true, order_closed: true } })
    expect(purchase().payment_status).toBe("failed")
    expect(code().activation_fee_paid).toBe(false)
    expect(code().status).toBe("inactive")
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(h.notifyAdmins).toHaveBeenCalledWith(
      `Shop activation payment too low: expected GH₵20.00, received GH₵0.10 (ref ${REF})`, "payment_mismatch", undefined, false,
    )
  })

  it("underpaid WhatsApp activation: not unlocked", async () => {
    seed({ is_activation: false, is_whatsapp_activation: true })
    await run(10)
    expect(purchase().payment_status).toBe("failed")
    expect(code().whatsapp_activated).toBe(false)
  })

  it("underpaid token purchase: no tokens credited", async () => {
    seed({ is_activation: false, tokens_purchased: 5 })
    await run(10)
    expect(purchase().payment_status).toBe("failed")
    expect(h.fake.rpc).not.toHaveBeenCalled()
  })

  it("exact payment: activated as today", async () => {
    seed()
    expect(await run(2000)).toEqual({ status: 200, body: { received: true } })
    expect(purchase().payment_status).toBe("completed")
    expect(code().activation_fee_paid).toBe(true)
    expect(h.notifyAdmins).not.toHaveBeenCalled()
  })

  it("one pesewa short is inside the 0.01 tolerance: activated", async () => {
    seed()
    await run(1999)
    expect(purchase().payment_status).toBe("completed")
    expect(code().activation_fee_paid).toBe(true)
  })

  it("two pesewas short: refused", async () => {
    seed()
    await run(1998)
    expect(purchase().payment_status).toBe("failed")
    expect(code().activation_fee_paid).toBe(false)
  })

  it("overpaid: activated", async () => {
    seed()
    await run(2500)
    expect(purchase().payment_status).toBe("completed")
    expect(code().activation_fee_paid).toBe(true)
    expect(h.notifyAdmins).not.toHaveBeenCalled()
  })

  it.each([[null], [0], [undefined]])("expected amount %s: no basis to compare, activated as today", async (amount_paid) => {
    seed({ amount_paid })
    await run(10)
    expect(purchase().payment_status).toBe("completed")
    expect(code().activation_fee_paid).toBe(true)
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(console.warn).toHaveBeenCalled()
  })

  it("re-delivery after an underpayment failed: still not activated, no second alert, order_closed", async () => {
    seed()
    await run(10)
    h.notifyAdmins.mockClear()
    expect(await run(10)).toEqual({ status: 200, body: { received: true, order_closed: true } })
    // even a full-amount re-delivery of the same reference cannot revive a failed purchase
    expect(await run(2000)).toEqual({ status: 200, body: { received: true, order_closed: true } })
    expect(code().activation_fee_paid).toBe(false)
    expect(h.notifyAdmins).not.toHaveBeenCalled()
  })

  it("re-delivery after completion: today's {received:true}", async () => {
    seed()
    await run(2000)
    expect(await run(2000)).toEqual({ status: 200, body: { received: true } })
  })
})
