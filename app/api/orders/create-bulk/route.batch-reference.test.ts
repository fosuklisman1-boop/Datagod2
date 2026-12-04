import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("@/lib/roles/require-capability", () => ({ requireCapability: vi.fn().mockResolvedValue(null) }))

// Fake supabase: records every insert payload per table. The wallet RPC succeeds, and an orders insert
// echoes its rows back (with ids) the way `.insert().select()` does.
const db = vi.hoisted(() => {
  const state = {
    tables: {} as Record<string, any[]>,
    inserts: {} as Record<string, any[][]>,
  }
  function builder(table: string): any {
    let inserted: any[] | null = null
    const b: any = new Proxy(function () {}, {
      get: (_t, p: string) => {
        if (p === "insert")
          return (payload: any) => {
            inserted = Array.isArray(payload) ? payload : [payload]
            ;(state.inserts[table] ??= []).push(inserted)
            return b
          }
        if (p === "single" || p === "maybeSingle")
          return () => Promise.resolve({ data: (state.tables[table] ?? [])[0] ?? null, error: null })
        if (p === "then")
          return (r: any, j: any) => {
            const data = inserted ? inserted.map((row, i) => ({ id: `o-${i + 1}`, ...row })) : state.tables[table] ?? []
            return Promise.resolve({ data, error: null }).then(r, j)
          }
        return () => b
      },
    })
    return b
  }
  const client = {
    from: (t: string) => builder(t),
    rpc: async () => ({ data: [{ new_balance: 60, old_balance: 100, new_total_spent: 40 }], error: null }),
    auth: { getUser: async () => ({ data: { user: { id: "user-1" } }, error: null }) },
  }
  return { state, client }
})

vi.mock("@supabase/supabase-js", () => ({ createClient: () => db.client }))
vi.mock("@/lib/supabase", () => ({ supabaseAdmin: db.client }))
vi.mock("@/lib/phone-verify-guard", () => ({ checkPhoneVerified: async () => ({ allowed: true }) }))
vi.mock("@/lib/customer-tracking-service", () => ({ customerTrackingService: {} }))
vi.mock("@/lib/blacklist", () => ({ isPhoneBlacklisted: async () => false }))
vi.mock("@/lib/mtn-fulfillment", () => ({
  isAutoFulfillmentEnabled: vi.fn(), createMTNOrder: vi.fn(), saveMTNTracking: vi.fn(), normalizePhoneNumber: (p: string) => p,
}))
vi.mock("@/lib/network-prefix-config", () => ({ getPrefixValidationConfig: async () => ({ enabled: false, map: {} }) }))
vi.mock("@/lib/mtn-providers/customer-verification", () => ({
  verifyRecipientsForOrder: async () => ({ verdicts: new Map(), blocking: false, blocked: [] }),
  NOT_VERIFIED_CODE: "RECIPIENT_NOT_VERIFIED",
}))

import { POST } from "./route"

// "Other" is neither MTN nor an auto-fulfillable network, so no async fulfillment runs.
const NETWORK = "Other"

beforeEach(() => {
  db.state.inserts = {}
  db.state.tables = {
    users: [{ role: "user", pricing_mode: null }],
    packages: [
      { id: "p1", network: NETWORK, size: "1", price: 10, dealer_price: 8 },
      { id: "p2", network: NETWORK, size: "2", price: 20, dealer_price: 16 },
    ],
    roles: [{ id: "r-user", slug: "user", rank: 0, is_system: true, archived_at: null }],
    role_package_prices: [],
    user_package_prices: [],
    orders: [],
  }
})

describe("POST /api/orders/create-bulk: batch reference", () => {
  it("stamps one batch_reference on every row, equal to the debit reference_id and the notification reference", async () => {
    const mk = (phone: string, volume_gb: number) => ({ phone_number: phone, volume_gb, network: NETWORK, price: 1 })
    const req = new Request("http://x/api/orders/create-bulk", {
      method: "POST",
      headers: { authorization: "Bearer tok", "content-type": "application/json" },
      body: JSON.stringify({ network: NETWORK, orders: [mk("0204123456", 1), mk("0204123457", 1), mk("0204123458", 2)] }),
    })
    const res = await POST(req as any)
    expect(res.status).toBe(200)

    const orderRows = db.state.inserts.orders.flat()
    expect(orderRows).toHaveLength(3)
    const refs = new Set(orderRows.map((r) => r.batch_reference))
    expect(refs.size).toBe(1)
    const ref = [...refs][0]
    expect(ref).toMatch(/^BULK-\d+-[0-9a-f]{6}$/)

    expect(db.state.inserts.transactions.flat()[0].reference_id).toBe(ref)
    const notif = db.state.inserts.notifications.flat()[0]
    expect(notif.reference_id).toBe(ref)
  })

  it("two batches in the same millisecond get different references", async () => {
    const spy = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000)
    try {
      const refs: string[] = []
      for (const phone of ["0204123456", "0204123457"]) {
        db.state.inserts = {}
        const req = new Request("http://x/api/orders/create-bulk", {
          method: "POST",
          headers: { authorization: "Bearer tok", "content-type": "application/json" },
          body: JSON.stringify({ network: NETWORK, orders: [{ phone_number: phone, volume_gb: 1, network: NETWORK, price: 1 }] }),
        })
        expect((await POST(req as any)).status).toBe(200)
        refs.push(db.state.inserts.orders.flat()[0].batch_reference)
      }
      expect(refs[0]).not.toBe(refs[1])
      expect(refs.every((r) => r.startsWith("BULK-1800000000000-"))).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })
})
