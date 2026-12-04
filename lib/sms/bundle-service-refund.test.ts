import { describe, it, expect, vi, beforeEach } from "vitest"

// Fraud Guard R1 Task 10: a failed wallet-paid units purchase must be refunded through the idempotent
// credit_wallet_safely, never through a negative deduct_wallet (which the RPC rejects since 0089).
const h = vi.hoisted(() => {
  const state = {
    creditUnitsError: true, // credit_sms_units_if_solvent errors (the failure that triggers a refund)
    retryMode: "error" as "error" | "duplicate" | "credited", // what the 2nd credit_sms_units_if_solvent call returns
    refInTx: false,
    refInPending: false,
    lookupError: false, // the "did the units land?" lookup itself errors
    safeMode: "ok" as "ok" | "already" | "error" | "throw",
    price: 0.05,
    calls: [] as { fn: string; args: any }[],
  }
  const bundleRow = { id: "b1", name: "5k", units: 5000, price_ghs: 150, owner_type_scope: "all", active: true, mode: "platform", sort_order: 0 }
  const notify = vi.fn()
  const fake: any = {
    rpc: (fn: string, args: any) => {
      state.calls.push({ fn, args })
      if (fn === "deduct_wallet") {
        if (args.p_amount <= 0) return Promise.resolve({ data: null, error: { message: "amount must be positive" } })
        return Promise.resolve({ data: [{ new_balance: 1 }], error: null })
      }
      if (fn === "credit_sms_units_if_solvent") {
        const nth = state.calls.filter((c) => c.fn === "credit_sms_units_if_solvent").length
        if (nth >= 2 && state.retryMode === "duplicate") return Promise.resolve({ data: [{ outcome: "duplicate", balance_after: null }], error: null })
        if (nth >= 2 && state.retryMode === "credited") return Promise.resolve({ data: [{ outcome: "credited", balance_after: args.p_units }], error: null })
        if (state.creditUnitsError) return Promise.resolve({ data: null, error: { message: "boom" } })
        return Promise.resolve({ data: [{ outcome: "credited", balance_after: args.p_units }], error: null })
      }
      if (fn === "credit_wallet_safely") {
        if (state.safeMode === "throw") return Promise.reject(new Error("network down"))
        if (state.safeMode === "error") return Promise.resolve({ data: null, error: { message: "db down" } })
        return Promise.resolve({
          data: [{ new_balance: 10, old_balance: 5, transaction_id: "t1", already_processed: state.safeMode === "already" }],
          error: null,
        })
      }
      return Promise.resolve({ data: null, error: null })
    },
    from: (table: string) => ({
      update: () => ({ eq: () => ({ is: () => Promise.resolve({ data: null, error: null }) }) }),
      select: () => ({
        eq: () => ({
          maybeSingle: () => {
            if (table === "sms_bundles") return Promise.resolve({ data: bundleRow, error: null })
            if (table === "sms_unit_transactions") {
              if (state.lookupError) return Promise.resolve({ data: null, error: { message: "lookup down" } })
              return Promise.resolve({ data: state.refInTx ? { id: "x" } : null, error: null })
            }
            if (table === "sms_pending_credits") return Promise.resolve({ data: state.refInPending ? { id: "y" } : null, error: null })
            if (table === "tenant_global_settings") return Promise.resolve({ data: { value: { amount: state.price } }, error: null })
            if (table === "sms_accounts") return Promise.resolve({ data: { status: "active", owner_type: "shop", mode: "platform" }, error: null })
            return Promise.resolve({ data: null, error: null })
          },
        }),
      }),
    }),
  }
  return { state, fake, bundleRow, notify }
})

vi.mock("@supabase/supabase-js", () => ({ createClient: () => h.fake }))
vi.mock("./wholesale", () => ({ getWholesaleCredits: () => Promise.resolve(1_000_000) }))
vi.mock("./kill-switch", () => ({ isSmsEnabled: () => Promise.resolve(true) }))
vi.mock("./notify", () => ({ notifyAdminSmsShortfall: () => Promise.resolve() }))
vi.mock("@/lib/sms-service", () => ({ notifyAdmins: (...a: any[]) => { h.notify(...a); return Promise.resolve() } }))

import { purchaseBundleViaWallet, purchaseUnitsByQuantity } from "./bundle-service"

const safeCalls = () => h.state.calls.filter((c) => c.fn === "credit_wallet_safely")
const issuedRef = () => h.state.calls.find((c) => c.fn === "credit_sms_units_if_solvent")!.args.p_ref as string

beforeEach(() => {
  h.state.calls.length = 0
  h.state.creditUnitsError = true
  h.state.retryMode = "error"
  h.state.refInTx = false
  h.state.refInPending = false
  h.state.lookupError = false
  h.state.safeMode = "ok"
  h.state.price = 0.05
  h.notify.mockClear()
})

describe.each([
  ["purchaseBundleViaWallet", () => purchaseBundleViaWallet("u1", "acc1", "b1"), 150, /^wallet-u1-b1-\d+$/],
  ["purchaseUnitsByQuantity", () => purchaseUnitsByQuantity("u1", "acc1", 1000), 50, /^wallet-qty-u1-acc1-\d+$/],
] as const)("%s refund on failed issuance", (_name, run, amount, refShape) => {
  it("credits the wallet once, idempotently, with the debited amount", async () => {
    const res = await run()
    expect(res.ok).toBe(false)
    expect(res.error).toBe("Failed to credit units (refunded)")
    expect(issuedRef()).toMatch(refShape)
    expect(safeCalls()).toHaveLength(1)
    expect(safeCalls()[0].args).toEqual({
      p_user_id: "u1",
      p_amount: amount,
      p_reference_id: `sms-refund-${issuedRef()}`,
      p_description: "SMS units purchase failed: refund",
      p_source: "sms_refund",
    })
    expect(h.notify).not.toHaveBeenCalled()
  })

  it("never calls deduct_wallet with a negative amount", async () => {
    await run()
    const debits = h.state.calls.filter((c) => c.fn === "deduct_wallet")
    expect(debits).toHaveLength(1)
    expect(debits[0].args.p_amount).toBe(amount)
    expect(debits.every((c) => c.args.p_amount > 0)).toBe(true)
  })

  it("treats an already-credited (idempotent) result as success", async () => {
    h.state.safeMode = "already"
    const res = await run()
    expect(res.error).toBe("Failed to credit units (refunded)")
    expect(h.notify).not.toHaveBeenCalled()
  })

  it("notifies admins (user id + amount only) when the refund credit errors, and still fails the purchase", async () => {
    h.state.safeMode = "error"
    const res = await run()
    expect(res.ok).toBe(false)
    expect(res.error).toBe("Failed to credit units. Your wallet refund is being processed by our team.")
    expect(h.notify).toHaveBeenCalledTimes(1)
    const msg = String(h.notify.mock.calls[0][0])
    expect(msg).toContain("u1")
    expect(msg).toContain(String(amount))
    expect(msg).not.toMatch(/\+?233|0\d{9}/)
  })

  it("notifies admins when the refund credit throws", async () => {
    h.state.safeMode = "throw"
    const res = await run()
    expect(res.ok).toBe(false)
    expect(h.notify).toHaveBeenCalledTimes(1)
  })

  it("retries issuance once with the same ref and args before refunding", async () => {
    await run()
    const issues = h.state.calls.filter((c) => c.fn === "credit_sms_units_if_solvent")
    expect(issues).toHaveLength(2)
    expect(issues[1].args).toEqual(issues[0].args)
  })

  it("retry returns duplicate (earlier txn committed) and the ledger has it -> no refund", async () => {
    h.state.retryMode = "duplicate"
    h.state.refInTx = true
    const res = await run()
    expect(res.ok).toBe(true)
    expect(res.outcome).toBe("credited")
    expect(safeCalls()).toHaveLength(0)
  })

  it("retry returns duplicate but the landed-check sees nothing -> still no refund, admins alerted", async () => {
    h.state.retryMode = "duplicate"
    const res = await run()
    expect(res.ok).toBe(false)
    expect(safeCalls()).toHaveLength(0)
    expect(h.notify).toHaveBeenCalledTimes(1)
  })

  it("retry returns credited -> success, no refund", async () => {
    h.state.retryMode = "credited"
    const res = await run()
    expect(res.ok).toBe(true)
    expect(res.outcome).toBe("credited")
    expect(safeCalls()).toHaveLength(0)
  })

  it("does not refund when the units actually landed (ledger)", async () => {
    h.state.refInTx = true
    const res = await run()
    expect(res.ok).toBe(true)
    expect(safeCalls()).toHaveLength(0)
  })

  it("does not refund when the units are pending", async () => {
    h.state.refInPending = true
    const res = await run()
    expect(res.ok).toBe(true)
    expect(safeCalls()).toHaveLength(0)
  })

  it("does not refund when the landed-check itself errors (unknown), and alerts admins", async () => {
    h.state.lookupError = true
    const res = await run()
    expect(res.ok).toBe(false)
    expect(safeCalls()).toHaveLength(0)
    expect(h.notify).toHaveBeenCalledTimes(1)
  })
})
