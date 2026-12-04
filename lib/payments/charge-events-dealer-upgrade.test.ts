// Dealer upgrade order of operations: a replayed reference touches nothing, the subscription row is saved before the
// role is granted, and a failed subscription insert never leaves a dealer without a record.
import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => {
  type Row = Record<string, any>
  const tables: Record<string, Row[]> = {}
  const ops: string[] = []
  const state = { subInsertError: null as null | { message: string }, roleUpdateError: null as null | { message: string } }
  const fake: any = {
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = []
      let patch: Row | null = null
      let inserted = false
      const rows = () => (tables[table] ?? []).filter(r => filters.every(f => f(r)))
      const q: any = {
        select: () => q, order: () => q, limit: () => q, gte: () => q, lte: () => q, is: () => q, or: () => q,
        eq: (c: string, v: unknown) => { filters.push(r => r[c] === v); return q },
        neq: (c: string, v: unknown) => { filters.push(r => r[c] !== v); return q },
        in: (c: string, vs: unknown[]) => { filters.push(r => vs.includes(r[c])); return q },
        update: (p: Row) => { patch = p; if (table === "users") ops.push("users.update:" + JSON.stringify(p.role)); return q },
        insert: (ins: Row[]) => {
          inserted = true
          ops.push(`${table}.insert`)
          if (table === "user_subscriptions" && !state.subInsertError) tables[table] = [...(tables[table] ?? []), ...ins]
          return q
        },
        maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
        single: async () => ({ data: rows()[0] ?? null, error: null }),
        then: (ok: any, ko: any) => {
          let error: any = null
          if (inserted && table === "user_subscriptions") error = state.subInsertError
          if (patch && table === "users") {
            error = state.roleUpdateError
            if (!error) for (const r of rows()) Object.assign(r, patch)
          } else if (patch) for (const r of rows()) Object.assign(r, patch)
          return Promise.resolve({ data: rows().map(r => ({ id: r.id })), error }).then(ok, ko)
        },
      }
      return q
    },
    rpc: async () => ({ data: null, error: null }),
    auth: { admin: { updateUserById: vi.fn(async () => ({})) } },
  }
  const notifyAdmins = vi.fn(async (..._a: any[]) => {})
  const sendSMS = vi.fn(async (..._a: any[]) => {})
  return { tables, ops, state, fake, notifyAdmins, sendSMS }
})

vi.mock("@supabase/supabase-js", () => ({ createClient: () => h.fake }))
vi.mock("@/lib/sms-service", () => ({
  sendSMS: h.sendSMS,
  notifyAdmins: h.notifyAdmins,
  SMSTemplates: new Proxy({}, { get: () => () => "msg" }),
}))
vi.mock("@/lib/app-settings", () => ({ getJoinCommunityLink: vi.fn(async () => null) }))
vi.mock("@/lib/push-service", () => ({ sendPushToUser: vi.fn(async () => {}), notifyAdminsPush: vi.fn(async () => {}) }))
vi.mock("@/lib/internal-url", () => ({ getInternalBaseUrl: () => "http://localhost" }))
vi.mock("@/lib/results-checker-service", () => ({ notifyAdminsNewResultsCheckRequest: vi.fn(async () => {}) }))
vi.mock("@/lib/customer-tracking-service", () => ({ customerTrackingService: { trackCustomer: vi.fn(async () => ({ customerId: null })) } }))
vi.mock("@/lib/security-log", () => ({ logSecurityEvent: vi.fn() }))
vi.mock("@/lib/ussd/fulfill", () => ({ fulfillUssdOrder: vi.fn(async () => ({ success: true, message: "ok" })) }))

import { handleChargeSuccess } from "./charge-events"

const USER = "11111111-1111-4111-8111-111111111111"
const PLAN = "22222222-2222-4222-8222-222222222222"

function seed(reference: string) {
  h.tables.subscription_plans = [{ id: PLAN, price: 100, duration_days: 30 }]
  h.tables.wallet_payments = [{
    id: "wp-" + reference, reference, user_id: USER, status: "pending", order_id: PLAN, order_type: "dealer_upgrade", fee: 0, amount: 100,
  }]
  h.tables.users = [{ id: USER, role: "user", phone_number: "0200000111" }]
}

const pay = (reference: string) =>
  handleChargeSuccess({ reference, amount: 10000, id: 5, status: "success", metadata: { type: "dealer_upgrade", userId: USER, planId: PLAN } })

const roleWrites = () => h.ops.filter(o => o.startsWith("users.update"))

beforeEach(() => {
  for (const k of Object.keys(h.tables)) delete h.tables[k]
  h.ops.length = 0
  h.state.subInsertError = null
  h.state.roleUpdateError = null
  h.notifyAdmins.mockClear()
  h.sendSMS.mockClear()
})

describe("dealer upgrade order of operations", () => {
  it("replayed reference with an existing subscription: no role write, no side effects", async () => {
    seed("REF-1")
    h.tables.user_subscriptions = [{ id: "s1", user_id: USER, plan_id: PLAN, payment_reference: "REF-1" }]
    const res = await pay("REF-1")
    expect(roleWrites()).toEqual([])
    expect(h.ops).not.toContain("user_subscriptions.insert")
    expect(h.ops).not.toContain("notifications.insert")
    expect(h.sendSMS).not.toHaveBeenCalled()
    expect(h.fake.auth.admin.updateUserById).not.toHaveBeenCalled()
    expect(res).not.toBeNull()
    expect(await res!.json()).toEqual({ received: true })
    expect(h.tables.users[0].role).toBe("user")
  })

  it("subscription insert error: no role write, admins notified, 200 so the gateway stops retrying", async () => {
    seed("REF-2")
    h.state.subInsertError = { message: "date out of range" }
    const res = await pay("REF-2")
    expect(roleWrites()).toEqual([])
    expect(h.fake.auth.admin.updateUserById).not.toHaveBeenCalled()
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    const [msg, type, ref] = h.notifyAdmins.mock.calls[0]
    expect(type).toBe("dealer_upgrade_subscription_failed")
    expect(ref).toBe("REF-2")
    expect(String(msg)).toContain(USER)
    expect(String(msg)).not.toContain("0200000111")
    expect(res).not.toBeNull()
    expect(res!.status).toBe(200)
    expect(h.tables.users[0].role).toBe("user")
  })

  it("happy path: the subscription insert comes before the role update", async () => {
    seed("REF-3")
    const res = await pay("REF-3")
    const subAt = h.ops.indexOf("user_subscriptions.insert")
    const roleAt = h.ops.indexOf('users.update:"dealer"')
    expect(subAt).toBeGreaterThanOrEqual(0)
    expect(roleAt).toBeGreaterThan(subAt)
    expect(h.tables.users[0].role).toBe("dealer")
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(res).toBeNull()
  })

  it("lifetime plan (duration_days 9999999): end_date is clamped to 9999-12-31 and the role is then set", async () => {
    seed("REF-6")
    h.tables.subscription_plans[0].duration_days = 9999999
    await pay("REF-6")
    expect(h.tables.user_subscriptions[0].end_date).toBe("9999-12-31T23:59:59.999Z")
    expect(h.ops.indexOf('users.update:"dealer"')).toBeGreaterThan(h.ops.indexOf("user_subscriptions.insert"))
    expect(h.tables.users[0].role).toBe("dealer")
  })

  it("a normal 30-day plan keeps a real end date about 30 days out", async () => {
    seed("REF-7")
    await pay("REF-7")
    const days = (new Date(h.tables.user_subscriptions[0].end_date).getTime() - Date.now()) / 86400000
    expect(days).toBeGreaterThan(29.9)
    expect(days).toBeLessThan(30.1)
  })

  it("an existing dealer buying again with a NEW reference still gets a new subscription", async () => {
    seed("REF-4")
    h.tables.users[0].role = "dealer"
    h.tables.user_subscriptions = [{ id: "s1", user_id: USER, plan_id: PLAN, payment_reference: "REF-OLD" }]
    await pay("REF-4")
    expect(h.tables.user_subscriptions.map(s => s.payment_reference)).toEqual(["REF-OLD", "REF-4"])
    expect(h.ops).toContain("user_subscriptions.insert")
    expect(h.ops).toContain('users.update:"dealer"')
  })

  it("role update failing after the subscription was saved notifies admins", async () => {
    seed("REF-5")
    h.state.roleUpdateError = { message: "boom" }
    await pay("REF-5")
    expect(h.ops).toContain("user_subscriptions.insert")
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(h.notifyAdmins.mock.calls[0][2]).toBe("REF-5")
  })
})
