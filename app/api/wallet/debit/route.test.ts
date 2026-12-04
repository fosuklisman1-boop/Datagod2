import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

// ---- in-memory fake of the pieces of supabase the route touches ------------
type Row = Record<string, any>
const h = vi.hoisted(() => ({
  db: {} as Record<string, Row[]>,
  rpcCalls: [] as { fn: string; args: any }[],
  rpcImpl: null as null | ((fn: string, args: any) => any),
  updateError: null as null | { table: string; error: any },
  insertError: null as null | { table: string; error: any },
  failNextUpdate: null as null | ((table: string, patch: Row) => boolean),
  insertThrow: null as null | string,
}))

function builder(table: string) {
  const filters: ((r: Row) => boolean)[] = []
  let op: "select" | "update" | "insert" = "select"
  let patch: Row = {}
  let wantRows = false
  const b: any = {}
  b.select = (_cols?: string) => {
    if (op === "update" || op === "insert") wantRows = true
    return b
  }
  b.eq = (c: string, v: unknown) => (filters.push((r) => r[c] === v), b)
  b.is = (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), b)
  b.in = () => b
  b.update = (p: Row) => ((op = "update"), (patch = p), b)
  b.insert = (p: Row | Row[]) => {
    op = "insert"
    patch = Array.isArray(p) ? p[0] : p
    return b
  }
  b.delete = () => b
  const run = () => {
    const rows = (h.db[table] ||= [])
    if (op === "insert") {
      if (h.insertThrow === table) throw new Error("insert blew up")
      if (h.insertError?.table === table) return { data: null, error: h.insertError.error }
      rows.push({ ...patch })
      return { data: null, error: null }
    }
    const matched = rows.filter((r) => filters.every((f) => f(r)))
    if (op === "update") {
      if (h.updateError?.table === table) return { data: null, error: h.updateError.error }
      if (h.failNextUpdate?.(table, patch)) return { data: null, error: { message: "boom" } }
      // prod trigger enforce_order_state_machine: 'completed' is terminal for payment_status
      if (matched.some((r) => r.payment_status === "completed" && "payment_status" in patch && patch.payment_status !== "completed")) {
        return { data: null, error: { code: "23514", message: "payment_status cannot leave completed" } }
      }
      // prod trigger enforce_order_state_machine: order_status 'completed'/'reversed' cannot change to another value
      if (
        matched.some(
          (r) => (r.order_status === "completed" || r.order_status === "reversed") && "order_status" in patch && patch.order_status !== r.order_status,
        )
      ) {
        return { data: null, error: { code: "23514", message: "order_status cannot leave a terminal state" } }
      }
      matched.forEach((r) => Object.assign(r, patch)) // atomic: sync compare-and-set
      return { data: wantRows ? matched.map((r) => ({ id: r.id })) : null, error: null }
    }
    return { data: matched, error: null }
  }
  b.maybeSingle = () => Promise.resolve().then(() => {
    const r = run()
    return { data: (r.data as Row[] | null)?.[0] ?? null, error: r.error }
  })
  b.single = b.maybeSingle
  b.then = (res: any, rej: any) => Promise.resolve().then(run).then(res, rej)
  return b
}

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    auth: { getUser: async () => ({ data: { user: { id: "user-1" } }, error: null }) },
    from: (t: string) => builder(t),
    rpc: async (fn: string, args: any) => {
      h.rpcCalls.push({ fn, args })
      return h.rpcImpl ? h.rpcImpl(fn, args) : { data: null, error: null }
    },
  }),
}))
vi.mock("@/lib/roles/require-capability", () => ({ requireCapability: vi.fn().mockResolvedValue(null) }))
vi.mock("@/lib/phone-verify-guard", () => ({ checkPhoneVerified: vi.fn().mockResolvedValue({ allowed: true }) }))
const notifyAdmins = vi.fn().mockResolvedValue(undefined)
vi.mock("@/lib/sms-service", () => ({
  sendSMS: vi.fn().mockResolvedValue({}),
  notifyAdmins: (...a: unknown[]) => notifyAdmins(...a),
}))
vi.mock("@/lib/push-service", () => ({ sendPushToUser: vi.fn().mockResolvedValue({}) }))
vi.mock("@/lib/customer-tracking-service", () => ({
  customerTrackingService: { trackCustomer: vi.fn().mockResolvedValue(null) },
}))
vi.mock("@/lib/mtn-providers/outcome-hold", () => ({
  holdOutcomeUnknown: vi.fn(),
  isOutcomeUnknown: vi.fn().mockReturnValue(false),
}))
vi.mock("@/lib/blacklist", () => ({ isPhoneBlacklisted: vi.fn().mockResolvedValue(false) }))
const createMTNOrder = vi.fn()
vi.mock("@/lib/mtn-fulfillment", () => ({
  isAutoFulfillmentEnabled: vi.fn().mockResolvedValue(true),
  createMTNOrder: (...a: unknown[]) => createMTNOrder(...a),
  saveMTNTracking: vi.fn().mockResolvedValue(undefined),
  normalizePhoneNumber: (p: string) => p,
}))

import { POST } from "./route"

const ORDER_ID = "order-1"
const baseOrder = (over: Row = {}): Row => ({
  id: ORDER_ID,
  shop_id: "shop-1",
  profit_amount: 0,
  parent_shop_id: null,
  parent_profit_amount: 0,
  network: "MTN",
  volume_gb: "1",
  customer_phone: "0240000000",
  customer_email: "a@b.c",
  customer_name: "C",
  total_price: 10,
  queue: null,
  payment_status: "pending",
  order_status: "pending",
  ...over,
})

const post = (body: Row) =>
  POST(
    new NextRequest("http://localhost/api/wallet/debit", {
      method: "POST",
      headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  )

const deductCalls = () => h.rpcCalls.filter((c) => c.fn === "deduct_wallet")

beforeEach(() => {
  vi.clearAllMocks()
  process.env.NEXT_PUBLIC_SUPABASE_URL = "http://x"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "svc"
  h.db = { shop_orders: [baseOrder()], transactions: [], admin_settings: [] }
  h.rpcCalls = []
  h.updateError = null
  h.insertError = null
  h.failNextUpdate = null
  h.insertThrow = null
  h.rpcImpl = (fn) =>
    fn === "deduct_wallet"
      ? { data: [{ old_balance: 100, new_balance: 90, new_total_spent: 10 }], error: null }
      : fn === "credit_wallet_safely"
        ? { data: [{ new_balance: 100, old_balance: 90, transaction_id: "t", already_processed: false }], error: null }
        : { data: null, error: null }
  createMTNOrder.mockResolvedValue({ success: true, order_id: "p-1", provider: "datakazina" })
})

describe("POST /api/wallet/debit verifies the order before moving money", () => {
  it("unknown order -> 404 and no debit", async () => {
    const res = await post({ amount: 10, orderId: "nope" })
    expect(res.status).toBe(404)
    expect(deductCalls()).toHaveLength(0)
    expect(h.db.transactions).toHaveLength(0)
  })

  it("already-paid order -> 409 'Order already paid' and no debit", async () => {
    h.db.shop_orders = [baseOrder({ payment_status: "completed" })]
    const res = await post({ amount: 10, orderId: ORDER_ID })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe("Order already paid")
    expect(deductCalls()).toHaveLength(0)
    expect(h.db.transactions).toHaveLength(0)
  })

  it("amount mismatch over 0.01 -> 400, no debit, order untouched", async () => {
    const res = await post({ amount: 9, orderId: ORDER_ID })
    expect(res.status).toBe(400)
    expect(deductCalls()).toHaveLength(0)
    expect(h.db.shop_orders[0].payment_status).toBe("pending")
    expect(h.db.shop_orders[0].order_status).toBe("pending")
  })

  it("amount within 0.01 tolerance is accepted", async () => {
    const res = await post({ amount: 10.005, orderId: ORDER_ID })
    expect(res.status).toBe(200)
    expect(deductCalls()).toHaveLength(1)
  })

  it("an unpaid order whose order_status is already terminal is paid without touching order_status", async () => {
    for (const terminal of ["completed", "reversed"]) {
      vi.clearAllMocks()
      h.rpcCalls = []
      h.db.transactions = []
      h.db.shop_orders = [baseOrder({ order_status: terminal })]
      const res = await post({ amount: 10, orderId: ORDER_ID })
      expect(res.status).toBe(200)
      expect(h.db.shop_orders[0]).toMatchObject({ payment_status: "completed", order_status: terminal })
      expect(notifyAdmins).not.toHaveBeenCalled()
    }
  })

  it("missing orderId -> 400, no debit", async () => {
    const res = await post({ amount: 10 })
    expect(res.status).toBe(400)
    expect(deductCalls()).toHaveLength(0)
  })

  it("valid unpaid order: one debit, tx references the order, order paid, fulfilment called", async () => {
    const res = await post({ amount: 10, orderId: ORDER_ID, description: "Purchase: MTN 1" })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ success: true, newBalance: 90, amount: 10, reference: ORDER_ID })
    expect(deductCalls()).toHaveLength(1)
    expect(deductCalls()[0].args).toEqual({ p_user_id: "user-1", p_amount: 10 })
    expect(h.db.transactions).toHaveLength(1)
    expect(h.db.transactions[0]).toMatchObject({ reference_id: ORDER_ID, type: "debit", amount: 10 })
    expect(h.db.shop_orders[0]).toMatchObject({ payment_status: "completed", order_status: "pending" })
    await vi.waitFor(() => expect(createMTNOrder).toHaveBeenCalledTimes(1))
    expect(createMTNOrder.mock.calls[0][0]).toMatchObject({ client_ref: ORDER_ID, size_gb: 1 })
  })

  it("two simultaneous requests for one unpaid order debit exactly once", async () => {
    const [a, b] = await Promise.all([
      post({ amount: 10, orderId: ORDER_ID }),
      post({ amount: 10, orderId: ORDER_ID }),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    expect(deductCalls()).toHaveLength(1)
    expect(h.db.transactions).toHaveLength(1)
  })

  it("insufficient balance releases the claim so the order can be paid later", async () => {
    h.rpcImpl = () => ({ data: [], error: null })
    const res = await post({ amount: 10, orderId: ORDER_ID })
    expect(res.status).toBe(400)
    expect(h.db.shop_orders[0].payment_status).toBe("pending")
    expect(h.db.transactions).toHaveLength(0)
  })

  it("deduct RPC error releases the claim", async () => {
    h.rpcImpl = () => ({ data: null, error: { message: "db" } })
    const res = await post({ amount: 10, orderId: ORDER_ID })
    expect(res.status).toBe(400)
    expect(h.db.shop_orders[0].payment_status).toBe("pending")
  })

  it("transaction insert failure after the debit releases the claim and refunds idempotently", async () => {
    h.insertError = { table: "transactions", error: { message: "nope" } }
    const res = await post({ amount: 10, orderId: ORDER_ID })
    expect(res.status).toBe(400)
    expect(h.db.shop_orders[0].payment_status).toBe("pending")
    const refund = h.rpcCalls.find((c) => c.fn === "credit_wallet_safely")
    expect(refund?.args).toMatchObject({ p_user_id: "user-1", p_amount: 10 })
    expect(refund?.args.p_reference_id).toMatch(/^refund-wallet-debit-order-1-[0-9a-f-]{36}$/)
    expect(refund?.args.p_source).toBe("wallet_debit_refund")
    expect(notifyAdmins).not.toHaveBeenCalled()
  })

  it("two failed attempts on one order produce two distinct refund references", async () => {
    h.insertError = { table: "transactions", error: { message: "nope" } }
    await post({ amount: 10, orderId: ORDER_ID })
    await post({ amount: 10, orderId: ORDER_ID })
    const refs = h.rpcCalls.filter((c) => c.fn === "credit_wallet_safely").map((c) => c.args.p_reference_id)
    expect(refs).toHaveLength(2)
    expect(new Set(refs).size).toBe(2)
    expect(h.db.shop_orders[0].payment_status).toBe("pending")
  })

  it("refund already_processed: no release, admins alerted, post-debit 500", async () => {
    h.insertError = { table: "transactions", error: { message: "nope" } }
    h.rpcImpl = (fn) =>
      fn === "deduct_wallet"
        ? { data: [{ old_balance: 100, new_balance: 90, new_total_spent: 10 }], error: null }
        : { data: [{ already_processed: true }], error: null }
    const res = await post({ amount: 10, orderId: ORDER_ID })
    expect(res.status).toBe(500)
    expect(h.db.shop_orders[0].payment_status).toBe("processing")
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(String(notifyAdmins.mock.calls[0][0])).toContain(ORDER_ID)
  })

  it("refund RPC error: no release, admins alerted, post-debit 500", async () => {
    h.insertError = { table: "transactions", error: { message: "nope" } }
    h.rpcImpl = (fn) =>
      fn === "deduct_wallet"
        ? { data: [{ old_balance: 100, new_balance: 90, new_total_spent: 10 }], error: null }
        : { data: null, error: { message: "rpc down" } }
    const res = await post({ amount: 10, orderId: ORDER_ID })
    expect(res.status).toBe(500)
    expect(h.db.shop_orders[0].payment_status).toBe("processing")
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
  })

  it("an exception after the debit alerts admins, keeps the claim, no refund, 500", async () => {
    h.insertThrow = "transactions"
    const res = await post({ amount: 10, orderId: ORDER_ID })
    expect(res.status).toBe(500)
    expect(deductCalls()).toHaveLength(1)
    expect(h.rpcCalls.find((c) => c.fn === "credit_wallet_safely")).toBeUndefined()
    expect(h.db.shop_orders[0].payment_status).toBe("processing")
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    const msg = String(notifyAdmins.mock.calls[0][0])
    expect(msg).toContain(ORDER_ID)
    expect(msg).not.toContain("0240000000")
  })

  it("a post-payment step throwing after 'completed' still answers success and only low-key alerts", async () => {
    h.db.shop_orders = [baseOrder({ profit_amount: 2 })]
    h.insertThrow = "shop_profits"
    const res = await post({ amount: 10, orderId: ORDER_ID })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ success: true, newBalance: 90, amount: 10, reference: ORDER_ID })
    expect(h.db.shop_orders[0].payment_status).toBe("completed")
    expect(h.rpcCalls.find((c) => c.fn === "credit_wallet_safely")).toBeUndefined()
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    const msg = String(notifyAdmins.mock.calls[0][0])
    expect(msg).toContain("post-payment step failed; order is paid")
    expect(msg).toContain(ORDER_ID)
    expect(msg).not.toContain("0240000000")
  })

  it("an exception before the debit releases the claim", async () => {
    h.rpcImpl = () => {
      throw new Error("rpc threw")
    }
    const res = await post({ amount: 10, orderId: ORDER_ID })
    expect(res.status).toBe(500)
    expect(h.db.shop_orders[0].payment_status).toBe("pending")
    expect(notifyAdmins).not.toHaveBeenCalled()
  })

  it("non-finite or non-numeric amount -> 400, no debit", async () => {
    for (const amount of ["abc", null, "Infinity", {}]) {
      const res = await post({ amount, orderId: ORDER_ID })
      expect(res.status).toBe(400)
    }
    expect(deductCalls()).toHaveLength(0)
  })

  it("debits the order's total_price, not the client amount", async () => {
    await post({ amount: 10.005, orderId: ORDER_ID })
    expect(deductCalls()[0].args.p_amount).toBe(10)
    expect(h.db.transactions[0].amount).toBe(10)
  })

  it("payment already in progress -> 409 'Payment already in progress'", async () => {
    h.db.shop_orders = [baseOrder({ payment_status: "processing" })]
    const res = await post({ amount: 10, orderId: ORDER_ID })
    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe("Payment already in progress")
  })

  it("insufficient balance leaves the order NOT completed (trigger forbids leaving completed)", async () => {
    h.rpcImpl = () => ({ data: [], error: null })
    await post({ amount: 10, orderId: ORDER_ID })
    expect(h.db.shop_orders[0].payment_status).not.toBe("completed")
    expect(h.db.shop_orders[0].payment_status).toBe("pending")
  })

  it("claim uses 'processing', never 'completed', before the money moves", async () => {
    let seenDuringDebit: string | undefined
    h.rpcImpl = (fn) => {
      if (fn === "deduct_wallet") seenDuringDebit = h.db.shop_orders[0].payment_status
      return fn === "deduct_wallet" ? { data: [{ old_balance: 100, new_balance: 90, new_total_spent: 10 }], error: null } : { data: null, error: null }
    }
    await post({ amount: 10, orderId: ORDER_ID })
    expect(seenDuringDebit).toBe("processing")
    expect(h.db.shop_orders[0].payment_status).toBe("completed")
  })

  it("an order already being paid ('processing') is refused with 409 and no debit", async () => {
    h.db.shop_orders = [baseOrder({ payment_status: "processing" })]
    const res = await post({ amount: 10, orderId: ORDER_ID })
    expect(res.status).toBe(409)
    expect(deductCalls()).toHaveLength(0)
  })

  it("final completed write failing after the debit alerts admins, does not refund, keeps the claim", async () => {
    h.failNextUpdate = (t, p) => t === "shop_orders" && p.payment_status === "completed"
    const res = await post({ amount: 10, orderId: ORDER_ID })
    expect(res.status).toBe(500)
    expect(deductCalls()).toHaveLength(1)
    expect(h.rpcCalls.find((c) => c.fn === "credit_wallet_safely")).toBeUndefined()
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    const msg = String(notifyAdmins.mock.calls[0][0])
    expect(msg).toContain(ORDER_ID)
    expect(msg).toContain("10")
    expect(msg).not.toContain("0240000000")
    expect(h.db.shop_orders[0].payment_status).toBe("processing")
  })

  it("a failed order (not completed) can still be paid, as before; failed claim restores its prior status", async () => {
    h.db.shop_orders = [baseOrder({ payment_status: "failed" })]
    h.rpcImpl = () => ({ data: [], error: null })
    await post({ amount: 10, orderId: ORDER_ID })
    expect(h.db.shop_orders[0].payment_status).toBe("failed")
  })
})
