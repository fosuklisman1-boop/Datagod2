import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { NextRequest } from "next/server"

// Security audit 2026-12-02 (C3): the Uzo USSD routes used to check the shared
// secret only when one was configured. With USSD_SECRET unset in prod, anyone
// could POST a forged msisdn and spend that number's wallet. Both routes must
// now fail closed.

const h = vi.hoisted(() => ({ mainCalls: 0, shopCalls: 0 }))
vi.mock("@/lib/ussd/router", () => ({
  router: async () => { h.mainCalls++; return { message: "menu", ussdServiceOp: 2 } },
}))
vi.mock("@/lib/ussd-shop/router", () => ({
  shopRouter: async () => { h.shopCalls++; return { message: "menu", ussdServiceOp: 2 } },
}))

import { POST as mainPOST } from "./route"
import { POST as shopPOST } from "../ussd-shop/route"

const BODY = { sessionID: "s1", msisdn: "233240000000", ussdServiceOp: 1, ussdString: "*1#", network: "MTN" }

function req(path: string, opts: { header?: string; query?: string } = {}) {
  const url = `https://www.datagod.store${path}${opts.query ? `?secret=${opts.query}` : ""}`
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (opts.header) headers["x-ussd-secret"] = opts.header
  return new NextRequest(url, { method: "POST", headers, body: JSON.stringify(BODY) })
}

const ROUTES = [
  { name: "main", path: "/api/ussd", env: "USSD_SECRET", post: mainPOST, calls: () => h.mainCalls },
  { name: "shop", path: "/api/ussd-shop", env: "USSD_SHOP_SECRET", post: shopPOST, calls: () => h.shopCalls },
] as const

describe.each(ROUTES)("USSD $name route secret gate", (r) => {
  const saved = process.env[r.env]
  beforeEach(() => { h.mainCalls = 0; h.shopCalls = 0 })
  afterEach(() => { if (saved === undefined) delete process.env[r.env]; else process.env[r.env] = saved })

  it("rejects every request when the secret is NOT configured (fail closed)", async () => {
    delete process.env[r.env]
    const res = await r.post(req(r.path, { header: "anything" }))
    expect(res.status).toBe(401)
    expect(r.calls()).toBe(0)
  })

  it("rejects a request with no secret", async () => {
    process.env[r.env] = "s3cret-value-123"
    const res = await r.post(req(r.path))
    expect(res.status).toBe(401)
    expect(r.calls()).toBe(0)
  })

  it("rejects a wrong secret, including a prefix of the right one", async () => {
    process.env[r.env] = "s3cret-value-123"
    expect((await r.post(req(r.path, { header: "wrong" }))).status).toBe(401)
    expect((await r.post(req(r.path, { header: "s3cret-value-12" }))).status).toBe(401)
    expect(r.calls()).toBe(0)
  })

  it("accepts the right secret in the x-ussd-secret header", async () => {
    process.env[r.env] = "s3cret-value-123"
    const res = await r.post(req(r.path, { header: "s3cret-value-123" }))
    expect(res.status).toBe(200)
    expect(r.calls()).toBe(1)
  })

  it("accepts the right secret in the ?secret= query (Uzo callback URL)", async () => {
    process.env[r.env] = "s3cret-value-123"
    const res = await r.post(req(r.path, { query: "s3cret-value-123" }))
    expect(res.status).toBe(200)
    expect(r.calls()).toBe(1)
  })
})
