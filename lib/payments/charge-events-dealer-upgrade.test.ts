// Dealer upgrade order of operations: a replayed reference touches nothing, the subscription row is saved before the
// role is granted, and a failed subscription insert never leaves a dealer without a record.
import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => {
  type Row = Record<string, any>
  const tables: Record<string, Row[]> = {}
  const ops: string[] = []
  const state = {
    subInsertError: null as null | { message: string; code?: string },
    roleUpdateError: null as null | { message: string },
    hideFirstSubLookup: false,
  }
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
        update: (p: Row) => {
          patch = p
          if (table === "users") ops.push("users.update:" + JSON.stringify(p.role))
          if (table === "user_subscriptions") ops.push("user_subscriptions.update")
          return q
        },
        insert: (ins: Row[]) => {
          inserted = true
          ops.push(`${table}.insert`)
          if (table === "user_subscriptions" && !state.subInsertError) tables[table] = [...(tables[table] ?? []), ...ins]
          return q
        },
        maybeSingle: async () => {
          if (table === "user_subscriptions" && state.hideFirstSubLookup) { state.hideFirstSubLookup = false; return { data: null, error: null } }
          return { data: rows()[0] ?? null, error: null }
        },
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

/** A fresh, active, owned subscription row (a half-finished earlier attempt). */
const sub = (ref: string, over: Record<string, any> = {}) => ({
  id: "s1", user_id: USER, plan_id: PLAN, payment_reference: ref, status: "active",
  end_date: new Date(Date.now() + 30 * 86400000).toISOString(),
  created_at: new Date(Date.now() - 60000).toISOString(),
  updated_at: "2020-01-01T00:00:00.000Z",
  ...over,
})

const pay = (reference: string) =>
  handleChargeSuccess({ reference, amount: 10000, id: 5, status: "success", metadata: { type: "dealer_upgrade", userId: USER, planId: PLAN } })

const roleWrites = () => h.ops.filter(o => o.startsWith("users.update"))

beforeEach(() => {
  for (const k of Object.keys(h.tables)) delete h.tables[k]
  h.ops.length = 0
  h.state.subInsertError = null
  h.state.roleUpdateError = null
  h.state.hideFirstSubLookup = false
  h.fake.auth.admin.updateUserById.mockClear()
  h.notifyAdmins.mockClear()
  h.sendSMS.mockClear()
})

describe("dealer upgrade order of operations", () => {
  it("replayed reference with an existing subscription: no role write, no side effects", async () => {
    seed("REF-1")
    h.tables.users[0].role = "dealer"
    h.tables.user_subscriptions = [sub("REF-1")]
    const res = await pay("REF-1")
    expect(roleWrites()).toEqual([])
    expect(h.ops).not.toContain("user_subscriptions.insert")
    expect(h.ops).not.toContain("notifications.insert")
    expect(h.sendSMS).not.toHaveBeenCalled()
    expect(h.fake.auth.admin.updateUserById).not.toHaveBeenCalled()
    expect(res).not.toBeNull()
    expect(await res!.json()).toEqual({ received: true })
    expect(h.tables.users[0].role).toBe("dealer")
  })

  it("replay with an active sub and role 'user' heals the role only: no SMS, notification or insert", async () => {
    seed("REF-H1")
    h.tables.user_subscriptions = [sub("REF-H1")]
    const res = await pay("REF-H1")
    expect(h.tables.users[0].role).toBe("dealer")
    expect(roleWrites()).toEqual(['users.update:"dealer"'])
    expect(h.ops).not.toContain("user_subscriptions.insert")
    expect(h.ops).not.toContain("notifications.insert")
    expect(h.sendSMS).not.toHaveBeenCalled()
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(await res!.json()).toEqual({ received: true })
  })

  it("heal touches the subscription's updated_at so the fraud rule sees it", async () => {
    seed("REF-T")
    h.tables.user_subscriptions = [sub("REF-T")]
    await pay("REF-T")
    expect(h.tables.users[0].role).toBe("dealer")
    expect(h.ops).toContain("user_subscriptions.update")
    expect(new Date(h.tables.user_subscriptions[0].updated_at).getTime()).toBeGreaterThan(Date.now() - 60000)
  })

  it("replay of a subscription owned by another user: no heal", async () => {
    seed("REF-O")
    h.tables.user_subscriptions = [sub("REF-O", { user_id: "99999999-9999-4999-8999-999999999999" })]
    await pay("REF-O")
    expect(roleWrites()).toEqual([])
    expect(h.tables.users[0].role).toBe("user")
  })

  it("replay of a subscription created 2 hours ago: no heal", async () => {
    seed("REF-OLD2")
    h.tables.user_subscriptions = [sub("REF-OLD2", { created_at: new Date(Date.now() - 2 * 3600000).toISOString() })]
    await pay("REF-OLD2")
    expect(roleWrites()).toEqual([])
    expect(h.ops).not.toContain("user_subscriptions.update")
  })

  it("replay of an active subscription whose end_date has passed: no heal", async () => {
    seed("REF-EXP")
    h.tables.user_subscriptions = [sub("REF-EXP", { end_date: new Date(Date.now() - 1000).toISOString() })]
    await pay("REF-EXP")
    expect(roleWrites()).toEqual([])
  })

  it("23505 but the subscription cannot be found (another constraint): alert admins, no role, order_closed", async () => {
    seed("REF-X")
    h.state.subInsertError = { message: "violates some other unique constraint", code: "23505" }
    const res = await pay("REF-X")
    expect(roleWrites()).toEqual([])
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(h.notifyAdmins.mock.calls[0][1]).toBe("dealer_upgrade_subscription_failed")
    expect(await res!.json()).toEqual({ received: true, order_closed: true })
  })

  it("replay with an inactive sub does not heal", async () => {
    seed("REF-H4")
    h.tables.user_subscriptions = [sub("REF-H4", { status: "expired" })]
    await pay("REF-H4")
    expect(roleWrites()).toEqual([])
    expect(h.tables.users[0].role).toBe("user")
  })

  it("replay with role 'admin' makes no write", async () => {
    seed("REF-H2")
    h.tables.users[0].role = "admin"
    h.tables.user_subscriptions = [sub("REF-H2")]
    await pay("REF-H2")
    expect(roleWrites()).toEqual([])
    expect(h.tables.users[0].role).toBe("admin")
  })

  it("replay with role 'dealer' makes no write", async () => {
    seed("REF-H3")
    h.tables.users[0].role = "dealer"
    h.tables.user_subscriptions = [sub("REF-H3")]
    await pay("REF-H3")
    expect(roleWrites()).toEqual([])
  })

  it("insert fails with 23505 (concurrent duplicate): no admin alert, already processed, role healed", async () => {
    seed("REF-D")
    h.tables.user_subscriptions = [sub("REF-D")]
    h.state.hideFirstSubLookup = true
    h.state.subInsertError = { message: "duplicate key", code: "23505" }
    const res = await pay("REF-D")
    expect(h.notifyAdmins).not.toHaveBeenCalled()
    expect(await res!.json()).toEqual({ received: true })
    expect(h.ops).not.toContain("notifications.insert")
    expect(h.sendSMS).not.toHaveBeenCalled()
    expect(h.tables.users[0].role).toBe("dealer")
  })

  it("invalid plan duration (undefined / NaN): no insert, no role, admins alerted, 200 order_closed", async () => {
    for (const bad of [undefined, NaN]) {
      h.ops.length = 0
      h.notifyAdmins.mockClear()
      seed("REF-N")
      h.tables.subscription_plans[0].duration_days = bad
      const res = await pay("REF-N")
      expect(h.ops).not.toContain("user_subscriptions.insert")
      expect(roleWrites()).toEqual([])
      expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
      expect(h.notifyAdmins.mock.calls[0][1]).toBe("dealer_upgrade_subscription_failed")
      expect(await res!.json()).toEqual({ received: true, order_closed: true })
    }
  })

  it("clamp boundary: a long but valid end date is kept, one past year 9999 is clamped", async () => {
    seed("REF-B1")
    h.tables.subscription_plans[0].duration_days = 2900000 // about year 9965
    await pay("REF-B1")
    const end = h.tables.user_subscriptions[0].end_date as string
    expect(end).not.toBe("9999-12-31T23:59:59.999Z")
    expect(new Date(end).getUTCFullYear()).toBeLessThan(9999)
    seed("REF-B2")
    h.tables.user_subscriptions = []
    h.tables.subscription_plans[0].duration_days = 3000000 // about year 10200
    await pay("REF-B2")
    expect(h.tables.user_subscriptions[0].end_date).toBe("9999-12-31T23:59:59.999Z")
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
    expect(await res!.json()).toEqual({ received: true, order_closed: true })
    expect(h.ops).not.toContain("notifications.insert")
    expect(h.sendSMS).not.toHaveBeenCalled()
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
    const res = await pay("REF-5")
    expect(h.ops).toContain("user_subscriptions.insert")
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(h.notifyAdmins.mock.calls[0][1]).toBe("dealer_upgrade_role_failed")
    expect(h.notifyAdmins.mock.calls[0][2]).toBe("REF-5")
    expect(res).toBeNull()
    expect(h.tables.users[0].role).toBe("user")
  })
})
