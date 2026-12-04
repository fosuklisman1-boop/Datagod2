import { beforeEach, describe, expect, it, vi } from "vitest"

const alert = vi.hoisted(() => ({ raise: vi.fn(async (..._a: any[]) => true) }))
vi.mock("@/lib/security-alerts", () => ({ raiseSecurityAlert: alert.raise }))

import { disputeFromEvent, paymentDetailsFromCharge, recordDispute, recordPaymentDetails } from "./paystack-capture"

beforeEach(() => {
  alert.raise.mockClear()
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

const NONE = { pay_channel: null, card_type: null, card_bin: null, card_country: null, card_bank: null, card_signature: null }

describe("paymentDetailsFromCharge", () => {
  it("reads the six fields from a card charge", () => {
    const out = paymentDetailsFromCharge({
      channel: "card",
      authorization: {
        card_type: "visa ", bin: "408408", country_code: "GH", bank: "TEST BANK", signature: "SIG_abc",
        last4: "4081", exp_month: "12", exp_year: "2030", account_name: "Ama Mensah", authorization_code: "AUTH_secret",
      },
      customer: { email: "a@b.com", phone: "0244000000" },
    })
    expect(out).toEqual({
      pay_channel: "card", card_type: "visa", card_bin: "408408", card_country: "GH", card_bank: "TEST BANK", card_signature: "SIG_abc",
    })
    expect(JSON.stringify(out)).not.toMatch(/4081|AUTH_secret|Ama|a@b\.com|0244000000/)
  })

  it("mobile_money with no authorization keeps only the channel", () => {
    expect(paymentDetailsFromCharge({ channel: "mobile_money" })).toEqual({ ...NONE, pay_channel: "mobile_money" })
  })

  it("trims every value to 64 chars", () => {
    const out = paymentDetailsFromCharge({ channel: "card", authorization: { bank: "B".repeat(200), signature: "s".repeat(100) } })
    expect(out.card_bank).toHaveLength(64)
    expect(out.card_signature).toHaveLength(64)
  })

  it("garbage in gives nulls", () => {
    expect(paymentDetailsFromCharge(null)).toEqual(NONE)
    expect(paymentDetailsFromCharge("x")).toEqual(NONE)
    expect(paymentDetailsFromCharge({ channel: 5, authorization: "no" })).toEqual(NONE)
  })
})

describe("recordPaymentDetails", () => {
  function updateDb(result: unknown) {
    const eq = vi.fn(() => result)
    const update = vi.fn(() => ({ eq }))
    return { db: { from: vi.fn(() => ({ update })) } as any, update, eq }
  }

  it("updates wallet_payments by reference with only the six fields", async () => {
    const { db, update, eq } = updateDb(Promise.resolve({ error: null }))
    await recordPaymentDetails(db, "REF1", { channel: "card", authorization: { bin: "408408", last4: "4081", authorization_code: "AUTH_x" } })
    expect(db.from).toHaveBeenCalledWith("wallet_payments")
    expect(update).toHaveBeenCalledWith({ ...NONE, pay_channel: "card", card_bin: "408408" })
    expect(eq).toHaveBeenCalledWith("reference", "REF1")
  })

  it("does not touch the db when nothing was captured", async () => {
    const { db } = updateDb(Promise.resolve({ error: null }))
    await recordPaymentDetails(db, "REF1", {})
    expect(db.from).not.toHaveBeenCalled()
  })

  it("resolves when the db throws", async () => {
    const db = { from: () => { throw new Error("db down") } } as any
    await expect(recordPaymentDetails(db, "REF1", { channel: "card" })).resolves.toBeUndefined()
  })

  it("resolves when the db rejects", async () => {
    const { db } = updateDb(Promise.reject(new Error("net")))
    await expect(recordPaymentDetails(db, "REF1", { channel: "card" })).resolves.toBeUndefined()
  })

  it("resolves when the db returns {error} (column missing before 0207)", async () => {
    const { db } = updateDb(Promise.resolve({ error: { message: "column pay_channel does not exist" } }))
    await expect(recordPaymentDetails(db, "REF1", { channel: "card" })).resolves.toBeUndefined()
  })

  it("logs only the reference and message, never the payload or authorization_code", async () => {
    const err = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { db } = updateDb(Promise.resolve({ error: { message: "nope" } }))
    await recordPaymentDetails(db, "REF1", { channel: "card", authorization: { authorization_code: "AUTH_secret", last4: "4081" } })
    expect(JSON.stringify(err.mock.calls)).not.toMatch(/AUTH_secret|4081/)
    expect(JSON.stringify(err.mock.calls)).toContain("REF1")
  })
})

describe("disputeFromEvent", () => {
  it("maps a dispute event", () => {
    expect(disputeFromEvent({ event: "charge.dispute.create", data: { id: 77, status: "awaiting-merchant-feedback", transaction: { reference: "R9", amount: 12345 } } }))
      .toEqual({ dispute_id: "77", reference: "R9", status: "awaiting-merchant-feedback", amount: 123.45, event: "charge.dispute.create" })
  })
  it("falls back to transaction_reference and null amount", () => {
    expect(disputeFromEvent({ event: "charge.dispute.resolve", data: { id: "d1", transaction_reference: "R2" } }))
      .toEqual({ dispute_id: "d1", reference: "R2", status: null, amount: null, event: "charge.dispute.resolve" })
  })
  it("returns null without an id", () => {
    expect(disputeFromEvent({ event: "charge.dispute.create", data: {} })).toBeNull()
    expect(disputeFromEvent(null)).toBeNull()
  })
})

describe("recordDispute", () => {
  const d = { dispute_id: "77", reference: "R9", status: "open", amount: 10, event: "charge.dispute.create" }

  function fakeDb(opts: { insertError?: any; payment?: any; throwOn?: string } = {}) {
    const insert = vi.fn(async () => {
      if (opts.throwOn === "insert") throw new Error("boom")
      return { error: opts.insertError ?? null }
    })
    const rpc = vi.fn(async () => ({ data: null, error: null }))
    const from = vi.fn((table: string) => {
      if (table === "payment_disputes") return { insert }
      return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: opts.payment ?? null, error: null }) }) }) }
    })
    return { db: { from, rpc } as any, insert, rpc }
  }

  it("inserts, flags the matching payment, and alerts on create", async () => {
    const { db, insert, rpc } = fakeDb({ payment: { id: "wp1", user_id: "u1" } })
    await recordDispute(db, d)
    expect(insert).toHaveBeenCalled()
    expect(rpc).toHaveBeenCalledWith("fraud_guard_record", {
      p_rule: "C1", p_table: "wallet_payments", p_id: "R9", p_user: "u1", p_verdict: "fail",
      p_reason: "payment disputed", p_detail: { event: "charge.dispute.create", status: "open" },
    })
    expect(alert.raise).toHaveBeenCalledWith({
      severity: "high", category: "payment_dispute", title: "Paystack dispute opened",
      detail: { dispute_id: "77", reference: "R9" }, dedupeKey: "77", dedupeWindowMin: 1440,
    })
  })

  it("does not alert for non-create events", async () => {
    const { db } = fakeDb({ payment: { id: "wp1", user_id: "u1" } })
    await recordDispute(db, { ...d, event: "charge.dispute.resolve" })
    expect(alert.raise).not.toHaveBeenCalled()
  })

  it("skips the rpc when no payment matches", async () => {
    const { db, rpc } = fakeDb()
    await recordDispute(db, d)
    expect(rpc).not.toHaveBeenCalled()
  })

  it("a duplicate delivery (23505) logs no warning and the alert path still runs, deduped by dispute_id", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    warn.mockClear()
    const { db } = fakeDb({ insertError: { code: "23505", message: "duplicate key" } })
    await recordDispute(db, d)
    expect(warn).not.toHaveBeenCalled()
    expect(alert.raise).toHaveBeenCalledTimes(1)
    expect(alert.raise).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: "77", dedupeWindowMin: 1440 }))
  })

  it("never throws: insert throws, insert {error}, alert throws", async () => {
    await expect(recordDispute(fakeDb({ throwOn: "insert" }).db, d)).resolves.toBeUndefined()
    await expect(recordDispute(fakeDb({ insertError: { code: "42P01", message: "no table" } }).db, d)).resolves.toBeUndefined()
    alert.raise.mockRejectedValueOnce(new Error("alert down"))
    await expect(recordDispute(fakeDb().db, d)).resolves.toBeUndefined()
  })
})
