import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const h = vi.hoisted(() => ({ admin: true, since: [] as string[] }))

vi.mock("@/lib/admin-auth", () => ({
  verifyAdminAccess: async () =>
    h.admin
      ? { isAdmin: true, userId: "a", errorResponse: null }
      : { isAdmin: false, userId: null, errorResponse: new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }) },
}))
vi.mock("@/lib/api-v2/store", () => ({ getAdminClient: () => ({}) }))
vi.mock("@/lib/fraud-guard/digest", () => ({
  buildFraudGuardSummary: async (_db: unknown, since: string) => {
    h.since.push(since)
    return { evaluated: 7, byRule: { H1: { fails: 1, exempt: 0, unknown: 0 } }, latest: [] }
  },
}))

import { GET } from "./route"

const req = (qs = "") => new NextRequest(`http://localhost/api/admin/fraud-guard/summary${qs}`)

describe("GET /api/admin/fraud-guard/summary", () => {
  beforeEach(() => {
    h.admin = true
    h.since = []
  })

  it("401 for a non-admin", async () => {
    h.admin = false
    expect((await GET(req())).status).toBe(401)
  })

  it("200 with the summary shape for an admin (default 1 day)", async () => {
    const res = await GET(req())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.evaluated).toBe(7)
    expect(body.byRule.H1.fails).toBe(1)
    expect(Array.isArray(body.latest)).toBe(true)
    const ageMs = Date.now() - Date.parse(h.since[0])
    expect(Math.abs(ageMs - 86_400_000)).toBeLessThan(5_000)
  })

  it("accepts 1..14 days", async () => {
    expect((await GET(req("?days=14"))).status).toBe(200)
    expect((await GET(req("?days=1"))).status).toBe(200)
  })

  it("400 for days outside 1..14 or not a whole number", async () => {
    for (const d of ["99", "0", "-1", "abc", "1.5"]) expect((await GET(req(`?days=${d}`))).status, d).toBe(400)
  })
})
